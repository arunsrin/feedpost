import { decodeEntities, resolveSafeUrl, sanitizeSummary, stripHtml, truncateText } from "./sanitize.js";
import type { ParsedFeed, ParsedItem } from "./types.js";

interface XmlElement {
  name: string;
  attrs: Record<string, string>;
  innerRaw: string;
  selfClosing: boolean;
}

function findTagEnd(xml: string, startIndex: number): number {
  let quote: string | null = null;
  for (let i = startIndex; i < xml.length; i++) {
    const ch = xml[i]!;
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

function parseAttributes(attrString: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(attrString)) !== null) {
    const key = match[1]!.toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? "";
    attrs[key] = decodeEntities(val).trim();
  }
  return attrs;
}

function parseStartTagHeader(rawInside: string): {
  name: string;
  attrString: string;
  selfClosing: boolean;
} | null {
  const trimmed = rawInside.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.startsWith("!") || trimmed.startsWith("?")) {
    return null;
  }
  const selfClosing = trimmed.endsWith("/");
  const body = selfClosing ? trimmed.slice(0, -1).trimEnd() : trimmed;
  const nameMatch = /^([a-zA-Z_][\w:.-]*)/.exec(body);
  if (!nameMatch) return null;
  const name = nameMatch[1]!;
  return {
    name,
    attrString: body.slice(name.length),
    selfClosing,
  };
}

/**
 * Quote-, comment-, and CDATA-aware linear scanner that finds all elements
 * matching `targetName` (case-insensitive) at the current depth.
 * Properly handles self-closing tags (<summary/>), attributes containing '>',
 * and literal closing tags inside <![CDATA[...]]>.
 */
function findElements(xml: string, targetName: string, maxResults = Infinity): XmlElement[] {
  const targetLower = targetName.toLowerCase();
  const results: XmlElement[] = [];
  const len = xml.length;
  let i = 0;

  while (i < len && results.length < maxResults) {
    const lt = xml.indexOf("<", i);
    if (lt === -1) break;

    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (xml.startsWith("<!", lt)) {
      const end = findTagEnd(xml, lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }

    const tagEnd = findTagEnd(xml, lt + 1);
    if (tagEnd === -1) break;

    const header = parseStartTagHeader(xml.slice(lt + 1, tagEnd));
    if (!header || header.name.toLowerCase() !== targetLower) {
      i = tagEnd + 1;
      continue;
    }

    if (header.selfClosing) {
      results.push({
        name: header.name,
        attrs: parseAttributes(header.attrString),
        innerRaw: "",
        selfClosing: true,
      });
      i = tagEnd + 1;
      continue;
    }

    // Scan forward for matching closing tag, tracking nested same-name tags
    let depth = 1;
    let sawNested = false;
    let scan = tagEnd + 1;
    let closeStart = -1;
    let closeEnd = -1;

    while (scan < len) {
      const nextLt = xml.indexOf("<", scan);
      if (nextLt === -1) break;

      if (xml.startsWith("<!--", nextLt)) {
        const end = xml.indexOf("-->", nextLt + 4);
        scan = end === -1 ? len : end + 3;
        continue;
      }
      if (xml.startsWith("<![CDATA[", nextLt)) {
        const end = xml.indexOf("]]>", nextLt + 9);
        scan = end === -1 ? len : end + 3;
        continue;
      }
      if (xml.startsWith("<?", nextLt)) {
        const end = xml.indexOf("?>", nextLt + 2);
        scan = end === -1 ? len : end + 2;
        continue;
      }

      const nextEnd = findTagEnd(xml, nextLt + 1);
      if (nextEnd === -1) break;

      const inside = xml.slice(nextLt + 1, nextEnd).trim();
      if (inside.startsWith("/")) {
        const closeNameMatch = /^\/\s*([a-zA-Z_][\w:.-]*)/.exec(inside);
        if (closeNameMatch && closeNameMatch[1]!.toLowerCase() === targetLower) {
          depth -= 1;
          if (depth === 0) {
            closeStart = nextLt;
            closeEnd = nextEnd + 1;
            break;
          }
        }
      } else {
        const nested = parseStartTagHeader(inside);
        if (nested && !nested.selfClosing && nested.name.toLowerCase() === targetLower) {
          depth += 1;
          sawNested = true;
        }
      }

      scan = nextEnd + 1;
    }

    if (closeStart === -1) {
      // If no nested same-name tag appeared before EOF, no later match can exist
      if (!sawNested) break;
      i = tagEnd + 1;
      continue;
    }

    results.push({
      name: header.name,
      attrs: parseAttributes(header.attrString),
      innerRaw: xml.slice(tagEnd + 1, closeStart),
      selfClosing: false,
    });
    i = closeEnd;
  }

  return results;
}

function getFirstElement(xml: string, tagName: string): XmlElement | null {
  const els = findElements(xml, tagName, 1);
  return els.length > 0 ? els[0]! : null;
}

/**
 * Decodes an XML element's inner content exactly ONCE:
 * - <![CDATA[...]]> segments are emitted verbatim (preserving literal HTML/text).
 * - Text segments outside CDATA have XML entities decoded once.
 * - XML comments outside CDATA are removed.
 */
function decodeXmlElementContent(innerRaw: string): string {
  if (!innerRaw) return "";
  const parts: string[] = [];
  let i = 0;
  const len = innerRaw.length;

  while (i < len) {
    const cdataStart = innerRaw.indexOf("<![CDATA[", i);
    const commentStart = innerRaw.indexOf("<!--", i);

    let nextIdx = -1;
    let kind: "cdata" | "comment" | null = null;
    if (cdataStart !== -1 && (commentStart === -1 || cdataStart < commentStart)) {
      nextIdx = cdataStart;
      kind = "cdata";
    } else if (commentStart !== -1) {
      nextIdx = commentStart;
      kind = "comment";
    }

    if (nextIdx === -1) {
      parts.push(decodeEntities(innerRaw.slice(i)));
      break;
    }

    if (nextIdx > i) {
      parts.push(decodeEntities(innerRaw.slice(i, nextIdx)));
    }

    if (kind === "cdata") {
      const end = innerRaw.indexOf("]]>", nextIdx + 9);
      if (end === -1) {
        parts.push(innerRaw.slice(nextIdx + 9));
        break;
      }
      parts.push(innerRaw.slice(nextIdx + 9, end));
      i = end + 3;
    } else {
      const end = innerRaw.indexOf("-->", nextIdx + 4);
      i = end === -1 ? len : end + 3;
    }
  }

  return parts.join("").trim();
}

function getTagPlainText(block: string, tagName: string): string | null {
  const el = getFirstElement(block, tagName);
  if (!el || el.selfClosing) return null;
  const decoded = decodeXmlElementContent(el.innerRaw).replace(/\s+/g, " ").trim();
  return decoded || null;
}

function getTagTitle(el: XmlElement | null): string | null {
  if (!el || el.selfClosing) return null;
  const type = (el.attrs.type ?? "").toLowerCase();
  const hasCdata = el.innerRaw.includes("<![CDATA[");
  const decoded = decodeXmlElementContent(el.innerRaw);
  if (!decoded) return null;
  if (type === "html" || type === "xhtml") {
    return stripHtml(decoded) || null;
  }
  const text = hasCdata ? decodeEntities(decoded) : decoded;
  return text.replace(/\s+/g, " ").trim() || null;
}

function getTagSummary(el: XmlElement | null, maxSummaryChars: number): string | null {
  if (!el || el.selfClosing) return null;
  const type = (el.attrs.type ?? "").toLowerCase();
  const decoded = decodeXmlElementContent(el.innerRaw);
  if (!decoded) return null;
  if (type === "text") {
    return truncateText(decoded, maxSummaryChars) || null;
  }
  return sanitizeSummary(decoded, maxSummaryChars);
}

function parseDateSeconds(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.trim();
  if (!cleaned) return null;
  const ms = Date.parse(cleaned);
  if (!Number.isFinite(ms)) return null;
  return Math.floor(ms / 1000);
}

function stripLeadingXmlProlog(xml: string): string {
  let i = 0;
  const len = xml.length;
  while (i < len) {
    while (i < len && /\s/.test(xml[i]!)) i += 1;
    if (xml.charCodeAt(i) === 0xfeff) {
      i += 1;
      continue;
    }
    if (xml.startsWith("<?", i)) {
      const end = xml.indexOf("?>", i + 2);
      if (end === -1) break;
      i = end + 2;
      continue;
    }
    if (xml.startsWith("<!--", i)) {
      const end = xml.indexOf("-->", i + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    if (xml.startsWith("<!DOCTYPE", i) || xml.startsWith("<!doctype", i)) {
      const end = findTagEnd(xml, i + 9);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    break;
  }
  return xml.slice(i);
}

function parseRssFeed(
  xml: string,
  feedUrl: string,
  maxSummaryChars: number,
  isRdf: boolean,
  truncated: boolean,
  maxItems: number,
): ParsedFeed {
  const channelEl = getFirstElement(xml, "channel");
  const channelInner = channelEl?.innerRaw ?? xml;

  // In RSS 1.0 (RDF), <item> elements are siblings of <channel> inside <rdf:RDF>.
  const itemContainer = isRdf ? xml : channelInner;
  const itemElements = findElements(itemContainer, "item", maxItems);

  // Feed title comes from <channel>'s header (excluding nested <item>s in RSS 2.0)
  const channelHeader = isRdf
    ? channelInner
    : channelInner.replace(/<item\b[\s\S]*$/i, "");
  const feedTitle = getTagTitle(getFirstElement(channelHeader, "title"));

  const items: ParsedItem[] = [];
  for (const itemEl of itemElements) {
    const block = itemEl.innerRaw;
    const rawLink = getTagPlainText(block, "link");
    const guid = getTagPlainText(block, "guid") ?? (isRdf ? itemEl.attrs["rdf:about"] ?? null : null);

    let url: string | null;
    if (rawLink) {
      url = resolveSafeUrl(rawLink, feedUrl);
      if (!url) continue; // Reject explicitly unsafe/invalid link schemes
    } else if (guid) {
      url = resolveSafeUrl(guid); // Only accept absolute http(s) permalink GUIDs
    } else {
      url = null;
    }
    if (!url) continue;

    const title = getTagTitle(getFirstElement(block, "title")) ?? url;
    const author =
      getTagPlainText(block, "dc:creator") ?? getTagPlainText(block, "author");
    const summary =
      getTagSummary(getFirstElement(block, "description"), maxSummaryChars) ??
      getTagSummary(getFirstElement(block, "content:encoded"), maxSummaryChars);
    const publishedAt =
      parseDateSeconds(getTagPlainText(block, "pubDate")) ??
      parseDateSeconds(getTagPlainText(block, "dc:date"));

    items.push({ guid, url, title, author, summary, publishedAt });
  }

  if (truncated && items.length === 0) {
    throw new Error("Feed exceeds size limit (no usable complete items in prefix)");
  }

  return { format: "rss", title: feedTitle, items };
}

function extractAtomLink(entryBlock: string, feedUrl: string): { url: string | null; sawLinkTag: boolean } {
  const candidates: Array<{ href: string; rel: string; type: string }> = [];
  let sawLinkTag = false;
  let i = 0;
  const len = entryBlock.length;

  while (i < len) {
    const lt = entryBlock.indexOf("<", i);
    if (lt === -1) break;
    if (entryBlock.startsWith("<!--", lt)) {
      const end = entryBlock.indexOf("-->", lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (entryBlock.startsWith("<![CDATA[", lt)) {
      const end = entryBlock.indexOf("]]>", lt + 9);
      i = end === -1 ? len : end + 3;
      continue;
    }
    const tagEnd = findTagEnd(entryBlock, lt + 1);
    if (tagEnd === -1) break;

    const header = parseStartTagHeader(entryBlock.slice(lt + 1, tagEnd));
    if (header && header.name.toLowerCase() === "link") {
      sawLinkTag = true;
      const attrs = parseAttributes(header.attrString);
      if (attrs.href) {
        const safe = resolveSafeUrl(attrs.href, feedUrl);
        if (safe) {
          candidates.push({
            href: safe,
            rel: (attrs.rel ?? "alternate").toLowerCase(),
            type: (attrs.type ?? "").toLowerCase(),
          });
        }
      }
    }
    i = tagEnd + 1;
  }

  if (candidates.length === 0) return { url: null, sawLinkTag };
  const alternateHtml = candidates.find(
    (c) => c.rel === "alternate" && (c.type === "" || c.type.includes("html")),
  );
  if (alternateHtml) return { url: alternateHtml.href, sawLinkTag };

  const alternate = candidates.find((c) => c.rel === "alternate");
  if (alternate) return { url: alternate.href, sawLinkTag };

  return { url: candidates[0]!.href, sawLinkTag };
}

function parseAtomFeed(
  xml: string,
  feedUrl: string,
  maxSummaryChars: number,
  truncated: boolean,
  maxItems: number,
): ParsedFeed {
  const feedEl = getFirstElement(xml, "feed");
  const root = feedEl?.innerRaw ?? xml;

  const entryElements = findElements(root, "entry", maxItems);
  const headerWithoutEntries = root.replace(/<entry\b[\s\S]*$/i, "");
  const feedTitle = getTagTitle(getFirstElement(headerWithoutEntries, "title"));

  const items: ParsedItem[] = [];
  for (const entryEl of entryElements) {
    const block = entryEl.innerRaw;
    const guid = getTagPlainText(block, "id");

    const { url: linkUrl, sawLinkTag } = extractAtomLink(block, feedUrl);
    let url = linkUrl;
    if (!url && !sawLinkTag && guid) {
      url = resolveSafeUrl(guid);
    }
    if (!url) continue;

    const title = getTagTitle(getFirstElement(block, "title")) ?? url;

    const authorEl = getFirstElement(block, "author");
    const author = authorEl && !authorEl.selfClosing
      ? (getTagPlainText(authorEl.innerRaw, "name") ?? (decodeXmlElementContent(authorEl.innerRaw).replace(/\s+/g, " ").trim() || null))
      : null;

    const summary =
      getTagSummary(getFirstElement(block, "summary"), maxSummaryChars) ??
      getTagSummary(getFirstElement(block, "content"), maxSummaryChars);

    const publishedAt =
      parseDateSeconds(getTagPlainText(block, "published")) ??
      parseDateSeconds(getTagPlainText(block, "updated"));

    items.push({ guid, url, title, author, summary, publishedAt });
  }

  if (truncated && items.length === 0) {
    throw new Error("Feed exceeds size limit (no usable complete entries in prefix)");
  }

  return { format: "atom", title: feedTitle, items };
}

function parseJsonFeed(text: string, feedUrl: string, maxSummaryChars: number, maxItems: number): ParsedFeed {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("Invalid JSON feed payload");
  }

  if (!data || typeof data !== "object" || !Array.isArray((data as { items?: unknown }).items)) {
    throw new Error("JSON document is not a valid JSON Feed (missing items array)");
  }

  const obj = data as {
    title?: unknown;
    items: Array<Record<string, unknown>>;
  };

  const feedTitle = typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : null;
  const items: ParsedItem[] = [];

  for (const entry of obj.items) {
    if (items.length >= maxItems) break;
    if (!entry || typeof entry !== "object") continue;
    const rawUrl =
      typeof entry.url === "string"
        ? entry.url
        : typeof entry.external_url === "string"
          ? entry.external_url
          : null;
    const rawId =
      typeof entry.id === "string" || typeof entry.id === "number"
        ? String(entry.id).trim() || null
        : null;

    let url: string | null;
    if (rawUrl) {
      url = resolveSafeUrl(rawUrl, feedUrl);
      if (!url) continue; // Reject explicitly unsafe/invalid URL schemes
    } else if (rawId) {
      url = resolveSafeUrl(rawId); // Only accept absolute http(s) IDs
    } else {
      url = null;
    }
    if (!url) continue;

    const title =
      typeof entry.title === "string" && entry.title.trim()
        ? entry.title.replace(/\s+/g, " ").trim()
        : url;

    let author: string | null = null;
    if (Array.isArray(entry.authors) && entry.authors.length > 0) {
      const names = entry.authors
        .map((a) =>
          a && typeof a === "object" && typeof (a as { name?: unknown }).name === "string"
            ? (a as { name: string }).name.trim()
            : "",
        )
        .filter(Boolean);
      if (names.length > 0) author = names.join(", ");
    } else if (
      entry.author &&
      typeof entry.author === "object" &&
      typeof (entry.author as { name?: unknown }).name === "string"
    ) {
      author = (entry.author as { name: string }).name.trim() || null;
    }

    let summary: string | null = null;
    if (typeof entry.summary === "string" && entry.summary.trim()) {
      summary = truncateText(entry.summary, maxSummaryChars) || null;
    } else if (typeof entry.content_text === "string" && entry.content_text.trim()) {
      summary = truncateText(entry.content_text, maxSummaryChars) || null;
    } else if (typeof entry.content_html === "string" && entry.content_html.trim()) {
      summary = sanitizeSummary(entry.content_html, maxSummaryChars);
    }

    const publishedAt =
      parseDateSeconds(typeof entry.date_published === "string" ? entry.date_published : null) ??
      parseDateSeconds(typeof entry.date_modified === "string" ? entry.date_modified : null);

    items.push({ guid: rawId, url, title, author, summary, publishedAt });
  }

  return { format: "json", title: feedTitle, items };
}

export interface ParseFeedOptions {
  truncated?: boolean;
  maxItems?: number;
}

const DEFAULT_MAX_ITEMS_PER_FEED = 50;

export function parseFeed(
  body: string,
  feedUrl: string,
  contentType = "",
  maxSummaryChars = 320,
  options: ParseFeedOptions = {},
): ParsedFeed {
  const truncated = options.truncated ?? false;
  const maxItems = Math.max(1, options.maxItems ?? DEFAULT_MAX_ITEMS_PER_FEED);
  const trimmed = body.trim();
  if (!trimmed) {
    throw new Error("Empty feed response");
  }

  const lowerCt = contentType.toLowerCase();
  if (lowerCt.includes("json") || trimmed.startsWith("{")) {
    if (truncated) {
      throw new Error("JSON feed exceeds size limit");
    }
    return parseJsonFeed(trimmed, feedUrl, maxSummaryChars, maxItems);
  }

  // Reject HTML error/challenge pages disguised as 200 OK responses
  const afterProlog = stripLeadingXmlProlog(trimmed);
  if (
    (lowerCt.includes("text/html") && !/^<(rss|rdf:RDF|feed)[\s>]/i.test(afterProlog)) ||
    /^<html[\s>]/i.test(afterProlog)
  ) {
    throw new Error("Received HTML page instead of feed XML");
  }

  if (/^<rss[\s>]/i.test(afterProlog)) {
    if (
      !truncated &&
      (!/<\/rss\s*>/i.test(afterProlog) ||
        (/<channel[\s>]/i.test(afterProlog) && !/<\/channel\s*>/i.test(afterProlog)))
    ) {
      throw new Error("Malformed RSS XML (unclosed root element)");
    }
    return parseRssFeed(afterProlog, feedUrl, maxSummaryChars, false, truncated, maxItems);
  }

  if (/^<rdf:RDF[\s>]/i.test(afterProlog)) {
    if (!truncated && !/<\/rdf:RDF\s*>/i.test(afterProlog)) {
      throw new Error("Malformed RDF XML (unclosed root element)");
    }
    return parseRssFeed(afterProlog, feedUrl, maxSummaryChars, true, truncated, maxItems);
  }

  if (/^<feed[\s>]/i.test(afterProlog)) {
    if (!truncated && !/<\/feed\s*>/i.test(afterProlog)) {
      throw new Error("Malformed Atom XML (unclosed feed element)");
    }
    return parseAtomFeed(afterProlog, feedUrl, maxSummaryChars, truncated, maxItems);
  }

  throw new Error("Unsupported or malformed feed format");
}
