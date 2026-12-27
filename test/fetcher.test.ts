import { describe, expect, it } from "vitest";
import { fetchFeedWithBudget } from "../src/fetcher.js";

describe("fetchFeedWithBudget", () => {
  it("sends conditional headers and handles 304 Not Modified", async () => {
    let seenHeaders: Headers | undefined;
    const mockFetch: typeof fetch = async (_url, init) => {
      seenHeaders = new Headers(init?.headers);
      return new Response(null, { status: 304, headers: { etag: '"v2"' } });
    };

    const budget = { remaining: 10 };
    const result = await fetchFeedWithBudget("https://example.com/rss", {
      etag: '"v1"',
      lastModified: "Sun, 27 Dec 2026 00:00:00 GMT",
      maxBodyBytes: 10240,
      budget,
      fetchFn: mockFetch,
    });

    expect(seenHeaders?.get("If-None-Match")).toBe('"v1"');
    expect(seenHeaders?.get("If-Modified-Since")).toBe("Sun, 27 Dec 2026 00:00:00 GMT");
    expect(seenHeaders?.get("User-Agent")).toContain("feedpost/1.0");
    expect(budget.remaining).toBe(9);
    expect(result).toEqual({
      kind: "not_modified",
      etag: '"v2"',
      lastModified: "Sun, 27 Dec 2026 00:00:00 GMT",
    });
  });

  it("follows manual redirects and decrements subrequest budget per hop", async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async (input) => {
      calls += 1;
      const url = String(input);
      if (url === "https://example.com/old") {
        return new Response(null, { status: 301, headers: { location: "/mid" } });
      }
      if (url === "https://example.com/mid") {
        return new Response(null, { status: 302, headers: { location: "https://cdn.example.com/feed.xml" } });
      }
      return new Response("<rss></rss>", { status: 200, headers: { "content-type": "application/xml" } });
    };

    const budget = { remaining: 10 };
    const result = await fetchFeedWithBudget("https://example.com/old", {
      maxBodyBytes: 10240,
      budget,
      fetchFn: mockFetch,
    });

    expect(calls).toBe(3);
    expect(budget.remaining).toBe(7);
    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.finalUrl).toBe("https://cdn.example.com/feed.xml");
    }
  });

  it("refuses to start a feed when remaining subrequest budget < 4", async () => {
    let called = false;
    const mockFetch: typeof fetch = async () => {
      called = true;
      return new Response("ok");
    };

    const budget = { remaining: 3 };
    const result = await fetchFeedWithBudget("https://example.com/rss", {
      maxBodyBytes: 10240,
      budget,
      fetchFn: mockFetch,
    });

    expect(called).toBe(false);
    expect(result.kind).toBe("budget_exhausted");
  });

  it("returns gone on HTTP 410 and truncates oversized bodies cleanly at maxBodyBytes", async () => {
    const goneFetch: typeof fetch = async () => new Response(null, { status: 410 });
    const gone = await fetchFeedWithBudget("https://example.com/dead", {
      maxBodyBytes: 10240,
      budget: { remaining: 10 },
      fetchFn: goneFetch,
    });
    expect(gone.kind).toBe("gone");

    const bigBody = "a".repeat(2048);
    const bigFetch: typeof fetch = async () =>
      new Response(bigBody, {
        status: 200,
        headers: { "content-type": "application/xml", "content-length": String(bigBody.length) },
      });
    const oversized = await fetchFeedWithBudget("https://example.com/huge", {
      maxBodyBytes: 1024,
      budget: { remaining: 10 },
      fetchFn: bigFetch,
    });
    expect(oversized.kind).toBe("ok");
    if (oversized.kind === "ok") {
      expect(oversized.truncated).toBe(true);
      expect(oversized.body.length).toBe(1024);
    }
  });

  it("strips conditional headers on cross-origin redirects and caps redirect loops", async () => {
    let secondHeaders: Headers | undefined;
    const crossOriginFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === "https://a.example.com/rss") {
        return new Response(null, { status: 301, headers: { location: "https://b.example.com/feed.xml" } });
      }
      secondHeaders = new Headers(init?.headers);
      return new Response("<rss></rss>", { status: 200, headers: { "content-type": "application/xml" } });
    };

    const res = await fetchFeedWithBudget("https://a.example.com/rss", {
      etag: '"secret-etag"',
      lastModified: "Sun, 27 Dec 2026 00:00:00 GMT",
      maxBodyBytes: 10240,
      budget: { remaining: 10 },
      fetchFn: crossOriginFetch,
    });
    expect(res.kind).toBe("ok");
    expect(secondHeaders?.get("If-None-Match")).toBeNull();
    expect(secondHeaders?.get("If-Modified-Since")).toBeNull();

    const loopFetch: typeof fetch = async () =>
      new Response(null, { status: 302, headers: { location: "https://loop.example.com/rss" } });
    const loopRes = await fetchFeedWithBudget("https://loop.example.com/rss", {
      maxBodyBytes: 10240,
      budget: { remaining: 10 },
      fetchFn: loopFetch,
    });
    expect(loopRes.kind).toBe("error");
    if (loopRes.kind === "error") expect(loopRes.error).toContain("Too many redirects");

    const badRedirectFetch: typeof fetch = async () =>
      new Response(null, { status: 302, headers: { location: "javascript:alert(1)" } });
    const badRes = await fetchFeedWithBudget("https://a.example.com/bad", {
      maxBodyBytes: 10240,
      budget: { remaining: 10 },
      fetchFn: badRedirectFetch,
    });
    expect(badRes.kind).toBe("error");
  });

  it("decodes non-UTF-8 (ISO-8859-1) feeds using Content-Type charset and XML prolog", async () => {
    // "café" in ISO-8859-1: 63 61 66 e9
    const latinBytes = new Uint8Array([
      ...new TextEncoder().encode('<?xml version="1.0" encoding="ISO-8859-1"?><rss version="2.0"><channel><title>caf'),
      0xe9,
      ...new TextEncoder().encode('</title></channel></rss>'),
    ]);
    const mockFetch: typeof fetch = async () =>
      new Response(latinBytes, { status: 200, headers: { "content-type": "application/xml" } });

    const res = await fetchFeedWithBudget("https://latin.example.com/rss", {
      maxBodyBytes: 10240,
      budget: { remaining: 10 },
      fetchFn: mockFetch,
    });
    expect(res.kind).toBe("ok");
    if (res.kind === "ok") {
      expect(res.body).toContain("café");
    }
  });
});
