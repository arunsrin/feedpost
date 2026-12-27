import { resolveSafeUrl } from "./sanitize.js";

export const INITIAL_SUBREQUEST_BUDGET = 40;
export const MIN_SUBREQUESTS_TO_START_FEED = 4;
const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 8000;

export interface FetchBudget {
  remaining: number;
}

export type FetchFeedResult =
  | {
      kind: "ok";
      finalUrl: string;
      body: string;
      contentType: string;
      etag: string | null;
      lastModified: string | null;
    }
  | {
      kind: "not_modified";
      etag: string | null;
      lastModified: string | null;
    }
  | {
      kind: "gone";
      error: string;
    }
  | {
      kind: "error";
      error: string;
      retryAfter: string | null;
    }
  | {
      kind: "budget_exhausted";
    };

async function readBodyWithCap(response: Response, maxBytes: number): Promise<string> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const contentLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Feed exceeds ${Math.round(maxBytes / 1024)} KiB limit`);
    }
  }

  if (!response.body) {
    const text = await response.text();
    const byteLen = new TextEncoder().encode(text).byteLength;
    if (byteLen > maxBytes) {
      throw new Error(`Feed exceeds ${Math.round(maxBytes / 1024)} KiB limit`);
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Feed exceeds ${Math.round(maxBytes / 1024)} KiB limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(combined);
}

export async function fetchFeedWithBudget(
  url: string,
  options: {
    etag?: string | null;
    lastModified?: string | null;
    maxBodyBytes: number;
    budget: FetchBudget;
    fetchFn?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<FetchFeedResult> {
  if (options.budget.remaining < MIN_SUBREQUESTS_TO_START_FEED) {
    return { kind: "budget_exhausted" };
  }

  const doFetch = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
  let currentUrl = resolveSafeUrl(url);
  if (!currentUrl) {
    return { kind: "error", error: "Invalid feed URL scheme", retryAfter: null };
  }

  const headers = new Headers({
    "User-Agent": "feedpost/1.0 (+https://github.com/arunsrin/feedpost)",
    Accept:
      "application/atom+xml, application/rss+xml, application/feed+json, application/xml, text/xml, application/json;q=0.9, */*;q=0.1",
  });
  if (options.etag) headers.set("If-None-Match", options.etag);
  if (options.lastModified) headers.set("If-Modified-Since", options.lastModified);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (options.budget.remaining <= 0) {
      return { kind: "budget_exhausted" };
    }
    options.budget.remaining -= 1;

    let response: Response;
    try {
      response = await doFetch(currentUrl, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { kind: "error", error: msg, retryAfter: null };
    }

    if (response.status >= 300 && response.status < 400 && response.status !== 304) {
      if (hop === MAX_REDIRECTS) {
        return { kind: "error", error: `Too many redirects (>${MAX_REDIRECTS})`, retryAfter: null };
      }
      const location = response.headers.get("location");
      const nextUrl = resolveSafeUrl(location, currentUrl);
      if (!nextUrl) {
        return { kind: "error", error: "Invalid redirect target URL", retryAfter: null };
      }
      currentUrl = nextUrl;
      continue;
    }

    if (response.status === 304) {
      return {
        kind: "not_modified",
        etag: response.headers.get("etag") ?? options.etag ?? null,
        lastModified: response.headers.get("last-modified") ?? options.lastModified ?? null,
      };
    }

    if (response.status === 410) {
      return { kind: "gone", error: "HTTP 410 Gone" };
    }

    if (!response.ok) {
      return {
        kind: "error",
        error: `HTTP ${response.status} ${response.statusText}`.trim(),
        retryAfter: response.headers.get("retry-after"),
      };
    }

    try {
      const body = await readBodyWithCap(response, options.maxBodyBytes);
      return {
        kind: "ok",
        finalUrl: currentUrl,
        body,
        contentType: response.headers.get("content-type") ?? "",
        etag: response.headers.get("etag"),
        lastModified: response.headers.get("last-modified"),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { kind: "error", error: msg, retryAfter: null };
    }
  }

  return { kind: "error", error: "Unexpected redirect loop termination", retryAfter: null };
}
