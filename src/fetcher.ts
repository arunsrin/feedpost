import { resolveSafeUrl } from "./sanitize.js";

export const INITIAL_SUBREQUEST_BUDGET = 40;
export const MIN_SUBREQUESTS_TO_START_FEED = 4;
const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 8000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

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
      truncated: boolean;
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

function sniffCharset(contentType: string, bytes: Uint8Array): string {
  const ctMatch = /charset\s*=\s*["']?([^"';\s]+)/i.exec(contentType);
  if (ctMatch && ctMatch[1]) {
    return ctMatch[1].trim();
  }

  const headLen = Math.min(bytes.byteLength, 256);
  const headAscii = new TextDecoder("ascii").decode(bytes.subarray(0, headLen));
  const xmlMatch = /<\?xml[^>]*encoding\s*=\s*["']([^"']+)["']/i.exec(headAscii);
  if (xmlMatch && xmlMatch[1]) {
    return xmlMatch[1].trim();
  }

  return "utf-8";
}

function decodeBytes(bytes: Uint8Array, contentType: string): string {
  const label = sniffCharset(contentType, bytes);
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

async function readBodyWithCap(
  response: Response,
  maxBytes: number,
  contentType: string,
): Promise<{ body: string; truncated: boolean }> {
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    const truncated = buf.byteLength > maxBytes;
    const slice = truncated ? buf.subarray(0, maxBytes) : buf;
    return { body: decodeBytes(slice, contentType), truncated };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          // slice() copies only the needed prefix so an oversized backing buffer can be GC'd immediately
          chunks.push(value.slice(0, remaining));
          total += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }

      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 1) {
    return { body: decodeBytes(chunks[0]!, contentType), truncated };
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { body: decodeBytes(combined, contentType), truncated };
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

  const initialOrigin = new URL(currentUrl).origin;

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

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (hop === MAX_REDIRECTS) {
        return { kind: "error", error: `Too many redirects (>${MAX_REDIRECTS})`, retryAfter: null };
      }
      const nextUrl = resolveSafeUrl(location, currentUrl);
      if (!nextUrl) {
        return { kind: "error", error: "Invalid redirect target URL", retryAfter: null };
      }
      // Never leak conditional validators across origins or to a different endpoint
      if (new URL(nextUrl).origin !== initialOrigin) {
        headers.delete("If-None-Match");
        headers.delete("If-Modified-Since");
      }
      currentUrl = nextUrl;
      continue;
    }

    if (response.status === 304) {
      await response.body?.cancel().catch(() => {});
      return {
        kind: "not_modified",
        etag: response.headers.get("etag") ?? options.etag ?? null,
        lastModified: response.headers.get("last-modified") ?? options.lastModified ?? null,
      };
    }

    if (response.status === 410) {
      await response.body?.cancel().catch(() => {});
      return { kind: "gone", error: "HTTP 410 Gone" };
    }

    if (!response.ok) {
      const retryAfter = response.headers.get("retry-after");
      await response.body?.cancel().catch(() => {});
      return {
        kind: "error",
        error: `HTTP ${response.status} ${response.statusText}`.trim(),
        retryAfter,
      };
    }

    try {
      const contentType = response.headers.get("content-type") ?? "";
      const { body, truncated } = await readBodyWithCap(response, options.maxBodyBytes, contentType);
      return {
        kind: "ok",
        finalUrl: currentUrl,
        body,
        contentType,
        etag: response.headers.get("etag"),
        lastModified: response.headers.get("last-modified"),
        truncated,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { kind: "error", error: msg, retryAfter: null };
    }
  }

  return { kind: "error", error: "Unexpected redirect loop termination", retryAfter: null };
}
