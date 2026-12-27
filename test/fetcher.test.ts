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

  it("returns gone on HTTP 410 and errors on oversized body", async () => {
    const goneFetch: typeof fetch = async () => new Response(null, { status: 410 });
    const gone = await fetchFeedWithBudget("https://example.com/dead", {
      maxBodyBytes: 10240,
      budget: { remaining: 10 },
      fetchFn: goneFetch,
    });
    expect(gone.kind).toBe("gone");

    const bigBody = "a".repeat(2048);
    const bigFetch: typeof fetch = async () =>
      new Response(bigBody, { status: 200, headers: { "content-type": "text/plain" } });
    const oversized = await fetchFeedWithBudget("https://example.com/huge", {
      maxBodyBytes: 1024,
      budget: { remaining: 10 },
      fetchFn: bigFetch,
    });
    expect(oversized.kind).toBe("error");
    if (oversized.kind === "error") {
      expect(oversized.error).toContain("1 KiB");
    }
  });
});
