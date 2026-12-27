const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
  bull: "•",
  middot: "·",
  times: "×",
  divide: "÷",
  minus: "−",
  euro: "€",
  pound: "£",
  yen: "¥",
  cent: "¢",
  laquo: "«",
  raquo: "»",
};

const TRACKING_PARAM_PREFIXES = ["utm_", "mc_", "pk_"];
const TRACKING_PARAMS = new Set([
  "fbclid",
  "gclid",
  "dclid",
  "msclkid",
  "yclid",
  "igshid",
  "ref_src",
  "ref_url",
  "oly_anon_id",
  "oly_enc_id",
  "_hsenc",
  "_hsmi",
]);

const SKIP_BLOCK_TAGS = new Set(["script", "style", "noscript", "iframe", "object", "embed", "svg"]);
const BLOCK_BREAK_TAGS = new Set(["br", "p", "div", "li", "h1", "h2", "h3", "h4", "h5", "h6", "tr", "blockquote"]);
const MAX_RAW_SUMMARY_HTML_CHARS = 16_384;

export function decodeEntities(input: string): string {
  if (!input || !input.includes("&")) return input;
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (match, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const codePoint = Number.parseInt(entity.slice(2), 16);
      if (Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff) {
        try {
          return String.fromCodePoint(codePoint);
        } catch {
          return match;
        }
      }
      return match;
    }
    if (entity.startsWith("#")) {
      const codePoint = Number.parseInt(entity.slice(1), 10);
      if (Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff) {
        try {
          return String.fromCodePoint(codePoint);
        } catch {
          return match;
        }
      }
      return match;
    }
    const lower = entity.toLowerCase();
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, lower)
      ? NAMED_ENTITIES[lower]!
      : match;
  });
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function findTagEnd(input: string, startIndex: number): number {
  let quote: string | null = null;
  for (let i = startIndex; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

/**
 * Single-pass linear HTML-to-text stripper.
 * - Drops HTML comments and skip-tags (<script>, <style>, etc.) even when unclosed.
 * - Decodes HTML entities strictly on text nodes so literal &lt;T&gt; is preserved.
 */
export function stripHtml(input: string): string {
  if (!input) return "";
  const parts: string[] = [];
  let i = 0;
  const len = input.length;
  let lowerInput: string | null = null;

  while (i < len) {
    const lt = input.indexOf("<", i);
    if (lt === -1) {
      parts.push(decodeEntities(input.slice(i)));
      break;
    }

    if (lt > i) {
      parts.push(decodeEntities(input.slice(i, lt)));
    }

    // HTML comment
    if (input.startsWith("<!--", lt)) {
      const endComment = input.indexOf("-->", lt + 4);
      i = endComment === -1 ? len : endComment + 3;
      parts.push(" ");
      continue;
    }

    const nextCh = input[lt + 1];
    // Standalone '<' not starting a tag (e.g. "a < b")
    if (!nextCh || !(/[a-zA-Z/!]/.test(nextCh))) {
      parts.push("<");
      i = lt + 1;
      continue;
    }

    const tagEnd = findTagEnd(input, lt + 1);
    if (tagEnd === -1) {
      // Malformed unclosed tag at end of string
      break;
    }

    const rawTag = input.slice(lt + 1, tagEnd).trim();
    const isClosing = rawTag.startsWith("/");
    const nameStart = isClosing ? 1 : 0;
    const nameMatch = /^([a-zA-Z][a-zA-Z0-9:-]*)/.exec(rawTag.slice(nameStart));
    const tagName = nameMatch ? nameMatch[1]!.toLowerCase() : "";
    const isSelfClosing = !isClosing && rawTag.endsWith("/");

    if (tagName && SKIP_BLOCK_TAGS.has(tagName) && !isClosing && !isSelfClosing) {
      if (lowerInput === null) lowerInput = input.toLowerCase();
      const closeToken = `</${tagName}`;
      let searchPos = tagEnd + 1;
      let closedAt = -1;
      while (searchPos < len) {
        const idx = lowerInput.indexOf(closeToken, searchPos);
        if (idx === -1) break;
        const afterName = input[idx + closeToken.length];
        if (!afterName || /[\s>/]/.test(afterName)) {
          const closeEnd = input.indexOf(">", idx + closeToken.length);
          closedAt = closeEnd === -1 ? len : closeEnd + 1;
          break;
        }
        searchPos = idx + closeToken.length;
      }
      // If unclosed, drop until EOF so script/style text cannot leak
      i = closedAt === -1 ? len : closedAt;
      parts.push(" ");
      continue;
    }

    if (tagName && BLOCK_BREAK_TAGS.has(tagName)) {
      parts.push(" ");
    }

    i = tagEnd + 1;
  }

  return parts.join("").replace(/\s+/g, " ").trim();
}

export function truncateText(input: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  const normalized = input.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  if (maxChars <= 1) return "…";
  const slice = normalized.slice(0, maxChars - 1);
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxChars * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[\s,.;:!?-]+$/, "")}…`;
}

export function sanitizeSummary(raw: string | null | undefined, maxChars: number): string | null {
  if (!raw || maxChars <= 0) return null;
  const bounded = raw.length > MAX_RAW_SUMMARY_HTML_CHARS
    ? raw.slice(0, MAX_RAW_SUMMARY_HTML_CHARS)
    : raw;
  const plain = stripHtml(bounded);
  if (!plain) return null;
  return truncateText(plain, maxChars);
}

export function stripHeaderCrlf(input: string): string {
  return input.replace(/[\r\n\u0000]+/g, " ").replace(/\s+/g, " ").trim();
}

export function resolveSafeUrl(raw: string | null | undefined, baseUrl?: string): string | null {
  if (!raw) return null;
  const cleaned = decodeEntities(raw).trim();
  if (!cleaned) return null;
  try {
    const parsed = baseUrl ? new URL(cleaned, baseUrl) : new URL(cleaned);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function canonicalizeUrl(raw: string): string | null {
  const safe = resolveSafeUrl(raw);
  if (!safe) return null;
  const url = new URL(safe);
  url.hash = "";
  const toDelete: string[] = [];
  for (const key of url.searchParams.keys()) {
    const lower = key.toLowerCase();
    if (TRACKING_PARAMS.has(lower) || TRACKING_PARAM_PREFIXES.some((p) => lower.startsWith(p))) {
      toDelete.push(key);
    }
  }
  for (const key of toDelete) {
    url.searchParams.delete(key);
  }
  url.hostname = url.hostname.toLowerCase();
  return url.toString();
}

export function normalizeFeedUrl(raw: string): string | null {
  const safe = resolveSafeUrl(raw);
  if (!safe) return null;
  const url = new URL(safe);
  url.hash = "";
  url.hostname = url.hostname.toLowerCase();
  if ((url.protocol === "https:" && url.port === "443") || (url.protocol === "http:" && url.port === "80")) {
    url.port = "";
  }
  return url.toString();
}

export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const arr = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < arr.length; i++) {
    hex += arr[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

export function truncateError(error: unknown, maxLen = 240): string {
  const msg = error instanceof Error ? error.message : String(error);
  return truncateText(stripHeaderCrlf(msg), maxLen);
}
