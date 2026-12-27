import { decodeEntities, resolveSafeUrl, sanitizeSummary, stripHtml } from "./sanitize.js";
import type { ParsedFeed, ParsedItem } from "./types.js";

function unwrapCdataAndDecode(raw: string): string {
  const withoutCdata = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  return decodeEntities(withoutCdata).trim();
}

function getTagContent(block: string, tagName: string): string | null {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}\\s*>`, "i");
  const match = re.exec(block);
  if (!match) return null;
  // Preserve raw HTML inside CDATA or entity-encoded HTML; strip only CDATA wrappers
  const raw = match[1]!.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim();
  return raw || null;
}

function getAllTagBlocks(xml: string, tagName: string): string[] {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}\\s*>`, "gi");
  const results: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml)) !== null) {
    results.push(match[1]!);
  }
  return results;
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

function parseDateSeconds(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const cleaned = unwrapCdataAndDecode(raw);
  if (!cleaned) return null;
  const ms = Date.parse(cleaned);
  if (!Number.isFinite(ms)) return null;
  return Math.floor(ms / 1000);
}

function cleanPlainText(raw: string | null): string | null {
  if (!raw) return null;
  // Handle double-encoded entities in XML titles (e.g. &amp;rsquo; or &lt;b&gt;)
  const unescaped = stripHtml(raw);
  return unescaped || null;
}

function parseRssFeed(xml: string, feedUrl: string, maxSummaryChars: number): ParsedFeed {
  const channelMatch = /<channel(?:\s[^>]*)?>([\s\S]*?)<\/channel\s*>/i.exec(xml);
  const root = channelMatch ? channelMatch[1]! : xml;

  const itemBlocks = getAllTagBlocks(root, "item");
  const headerWithoutItems = root.replace(/<item(?:\s[^>]*)?>[\s\S]*?<\/item\s*>/gi, "");
  const feedTitle = cleanPlainText(getTagContent(headerWithoutItems, "title"));

  const items: ParsedItem[] = [];
  for (const block of itemBlocks) {
    const rawLink = getTagContent(block, "link");
    const rawGuid = getTagContent(block, "guid");
    const guid = rawGuid ? unwrapCdataAndDecode(rawGuid) || null : null;

    let url: string | null;
    if (rawLink) {
      url = resolveSafeUrl(unwrapCdataAndDecode(rawLink), feedUrl);
      if (!url) continue; // Reject explicitly unsafe/invalid link schemes
    } else if (guid) {
      url = resolveSafeUrl(guid); // Only accept absolute http(s) permalink GUIDs
    } else {
      url = null;
    }
    if (!url) continue;

    const rawTitle = getTagContent(block, "title");
    const title = cleanPlainText(rawTitle) ?? url;

    const rawAuthor =
      getTagContent(block, "dc:creator") ?? getTagContent(block, "author");
    const author = cleanPlainText(rawAuthor);

    const rawSummary =
      getTagContent(block, "description") ?? getTagContent(block, "content:encoded");
    const summary = rawSummary
      ? sanitizeSummary(decodeEntities(rawSummary), maxSummaryChars)
      : null;

    const publishedAt =
      parseDateSeconds(getTagContent(block, "pubDate")) ??
      parseDateSeconds(getTagContent(block, "dc:date"));

    items.push({
      guid,
      url,
      title,
      author,
      summary,
      publishedAt,
    });
  }

  return { format: "rss", title: feedTitle, items };
}

function extractAtomLink(entryBlock: string, feedUrl: string): string | null {
  const re = /<link\b([^>]*)\/?>/gi;
  const candidates: Array<{ href: string; rel: string; type: string }> = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(entryBlock)) !== null) {
    const attrs = parseAttributes(match[1]!);
    if (!attrs.href) continue;
    const safe = resolveSafeUrl(attrs.href, feedUrl);
    if (!safe) continue;
    candidates.push({
      href: safe,
      rel: (attrs.rel ?? "alternate").toLowerCase(),
      type: (attrs.type ?? "").toLowerCase(),
    });
  }

  if (candidates.length === 0) return null;
  const alternateHtml = candidates.find(
    (c) => c.rel === "alternate" && (c.type === "" || c.type.includes("html")),
  );
  if (alternateHtml) return alternateHtml.href;

  const alternate = candidates.find((c) => c.rel === "alternate");
  if (alternate) return alternate.href;

  return candidates[0]!.href;
}

function parseAtomFeed(xml: string, feedUrl: string, maxSummaryChars: number): ParsedFeed {
  const feedMatch = /<feed(?:\s[^>]*)?>([\s\S]*?)<\/feed\s*>/i.exec(xml);
  const root = feedMatch ? feedMatch[1]! : xml;

  const entryBlocks = getAllTagBlocks(root, "entry");
  const headerWithoutEntries = root.replace(/<entry(?:\s[^>]*)?>[\s\S]*?<\/entry\s*>/gi, "");
  const feedTitle = cleanPlainText(getTagContent(headerWithoutEntries, "title"));

  const items: ParsedItem[] = [];
  for (const block of entryBlocks) {
    const rawId = getTagContent(block, "id");
    const guid = rawId ? unwrapCdataAndDecode(rawId) || null : null;

    let url = extractAtomLink(block, feedUrl);
    if (!url && !/<link\b/i.test(block) && guid) {
      url = resolveSafeUrl(guid);
    }
    if (!url) continue;

    const rawTitle = getTagContent(block, "title");
    const title = cleanPlainText(rawTitle) ?? url;

    const authorBlock = getTagContent(block, "author");
    const rawAuthor = authorBlock
      ? getTagContent(authorBlock, "name") ?? authorBlock
      : null;
    const author = cleanPlainText(rawAuthor);

    const rawSummary =
      getTagContent(block, "summary") ?? getTagContent(block, "content");
    const summary = rawSummary
      ? sanitizeSummary(decodeEntities(rawSummary), maxSummaryChars)
      : null;

    const publishedAt =
      parseDateSeconds(getTagContent(block, "published")) ??
      parseDateSeconds(getTagContent(block, "updated"));

    items.push({
      guid,
      url,
      title,
      author,
      summary,
      publishedAt,
    });
  }

  return { format: "atom", title: feedTitle, items };
}

function parseJsonFeed(text: string, feedUrl: string, maxSummaryChars: number): ParsedFeed {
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
        ? stripHtml(entry.title)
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

    const rawSummary =
      typeof entry.summary === "string"
        ? entry.summary
        : typeof entry.content_text === "string"
          ? entry.content_text
          : typeof entry.content_html === "string"
            ? entry.content_html
            : null;
    const summary = sanitizeSummary(rawSummary, maxSummaryChars);

    const publishedAt =
      parseDateSeconds(typeof entry.date_published === "string" ? entry.date_published : null) ??
      parseDateSeconds(typeof entry.date_modified === "string" ? entry.date_modified : null);

    items.push({
      guid: rawId,
      url,
      title,
      author,
      summary,
      publishedAt,
    });
  }

  return { format: "json", title: feedTitle, items };
}

export function parseFeed(
  body: string,
  feedUrl: string,
  contentType = "",
  maxSummaryChars = 320,
): ParsedFeed {
  const trimmed = body.trim();
  if (!trimmed) {
    throw new Error("Empty feed response");
  }

  const lowerCt = contentType.toLowerCase();
  if (lowerCt.includes("json") || trimmed.startsWith("{")) {
    return parseJsonFeed(trimmed, feedUrl, maxSummaryChars);
  }

  // Strip XML comments/processing instructions only for root element detection
  if (/<rss[\s>]/i.test(trimmed) || /<rdf:RDF[\s>]/i.test(trimmed) || /<channel[\s>]/i.test(trimmed)) {
    const hasOpenChannel = /<channel[\s>]/i.test(trimmed);
    const hasCloseChannel = /<\/channel\s*>/i.test(trimmed);
    const hasOpenRss = /<rss[\s>]/i.test(trimmed);
    const hasCloseRss = /<\/rss\s*>/i.test(trimmed);
    if ((hasOpenChannel && !hasCloseChannel) || (hasOpenRss && !hasCloseRss)) {
      throw new Error("Malformed RSS XML (unclosed root element)");
    }
    return parseRssFeed(trimmed, feedUrl, maxSummaryChars);
  }

  if (/<feed[\s>]/i.test(trimmed)) {
    if (!/<\/feed\s*>/i.test(trimmed)) {
      throw new Error("Malformed Atom XML (unclosed feed element)");
    }
    return parseAtomFeed(trimmed, feedUrl, maxSummaryChars);
  }

  throw new Error("Unsupported or malformed feed format");
}
