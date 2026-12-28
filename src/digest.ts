import { createMimeMessage } from "mimetext/browser";
import { formatLocalDate, formatLocalDateTime } from "./scheduler.js";
import { escapeHtml, resolveSafeUrl, stripHeaderCrlf } from "./sanitize.js";
import type {
  CadenceHours,
  DigestMessage,
  FeedErrorRow,
  UnsentItemRow,
} from "./types.js";

export interface DigestPartInfo {
  index: number; // 1-indexed
  total: number;
}

export interface BuildDigestInput {
  cadenceHours: CadenceHours;
  digestGroup?: string;
  slotKey: string;
  part?: DigestPartInfo;
  items: UnsentItemRow[];
  overflowCount: number;
  feedErrors: FeedErrorRow[];
  timezone: string;
  senderName: string;
  senderAddress: string;
  recipientAddress: string;
  nowSec: number;
}

interface FeedGroup {
  feedId: string;
  feedTitle: string;
  category: string;
  items: UnsentItemRow[];
}

interface CategoryGroup {
  category: string;
  itemCount: number;
  feeds: FeedGroup[];
}

function groupItems(items: UnsentItemRow[]): CategoryGroup[] {
  const categoryMap = new Map<string, Map<string, FeedGroup>>();

  for (const item of items) {
    const category = item.feed_category?.trim() || "";
    let feedsMap = categoryMap.get(category);
    if (!feedsMap) {
      feedsMap = new Map();
      categoryMap.set(category, feedsMap);
    }
    let feedGroup = feedsMap.get(item.feed_id);
    if (!feedGroup) {
      feedGroup = {
        feedId: item.feed_id,
        feedTitle: item.feed_title,
        category,
        items: [],
      };
      feedsMap.set(item.feed_id, feedGroup);
    }
    feedGroup.items.push(item);
  }

  const sortedCategories = [...categoryMap.entries()].sort(([a], [b]) => {
    if (!a && b) return 1;
    if (a && !b) return -1;
    return a.localeCompare(b);
  });

  return sortedCategories.map(([category, feedsMap]) => {
    const feeds = [...feedsMap.values()].sort((a, b) => a.feedTitle.localeCompare(b.feedTitle));
    const itemCount = feeds.reduce((sum, f) => sum + f.items.length, 0);
    return { category, itemCount, feeds };
  });
}

export function buildDigestSubject(
  cadenceHours: CadenceHours,
  items: UnsentItemRow[],
  feedErrors: FeedErrorRow[],
  timezone: string,
  nowSec: number,
  digestGroup = "main",
  part?: DigestPartInfo,
): string {
  const groupTag = digestGroup && digestGroup !== "main" ? ` · ${stripHeaderCrlf(digestGroup)}` : "";
  const partTag = part && part.total > 1 ? ` [${part.index}/${part.total}]` : "";
  const prefix = `[feedpost${groupTag} · ${cadenceHours}h]${partTag}`;
  const dateLabel = formatLocalDate(nowSec, timezone);

  if (items.length === 0 && feedErrors.length > 0) {
    const noun = feedErrors.length === 1 ? "feed error" : "feed errors";
    return stripHeaderCrlf(`${prefix} ${feedErrors.length} ${noun} (${dateLabel})`);
  }

  if (items.length === 1) {
    const singleFeed = stripHeaderCrlf(items[0]!.feed_title);
    return stripHeaderCrlf(`${prefix} 1 new item — ${singleFeed}`);
  }

  const feedCount = new Set(items.map((item) => item.feed_id)).size;
  const feedNoun = feedCount === 1 ? "feed" : "feeds";
  return stripHeaderCrlf(
    `${prefix} ${items.length} new items across ${feedCount} ${feedNoun} (${dateLabel})`,
  );
}

/**
 * RFC 2045 quoted-printable encoder for UTF-8 content.
 * Guarantees every output line is <= 76 ASCII octets using CRLF line breaks.
 */
export function encodeQuotedPrintable(input: string): string {
  const normalized = input.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const logicalLines = normalized.split("\n");
  const encoder = new TextEncoder();
  const maxLineLen = 76;
  const outLines: string[] = [];

  for (const logicalLine of logicalLines) {
    const bytes = encoder.encode(logicalLine);
    let current = "";

    for (let i = 0; i < bytes.length; i++) {
      const byte = bytes[i]!;
      const isLast = i === bytes.length - 1;
      const isPrintableAscii = byte >= 33 && byte <= 126 && byte !== 61; // exclude '='
      const isSpaceOrTab = byte === 32 || byte === 9;

      let token: string;
      if (isPrintableAscii || (isSpaceOrTab && !isLast)) {
        token = String.fromCharCode(byte);
      } else {
        token = `=${byte.toString(16).toUpperCase().padStart(2, "0")}`;
      }

      // Reserve 1 char for soft line break '=' if more bytes follow
      const limit = isLast ? maxLineLen : maxLineLen - 1;
      if (current.length + token.length > limit) {
        outLines.push(`${current}=`);
        current = token;
      } else {
        current += token;
      }
    }

    outLines.push(current);
  }

  return outLines.join("\r\n");
}

function renderPlainText(input: BuildDigestInput, groups: CategoryGroup[]): string {
  const lines: string[] = [];
  const dateLabel = formatLocalDate(input.nowSec, input.timezone);
  const digestGroup = input.digestGroup?.trim() || "main";
  const groupLabel = digestGroup !== "main" ? ` · ${digestGroup}` : "";
  const partLabel = input.part && input.part.total > 1 ? ` [${input.part.index}/${input.part.total}]` : "";
  lines.push(`feedpost${groupLabel} · ${input.cadenceHours}h digest${partLabel} — ${dateLabel}`);
  lines.push("=".repeat(Math.min(60, lines[0]!.length)));
  lines.push("");

  const namedGroups = groups.filter((g) => g.category);
  if (namedGroups.length > 0) {
    lines.push(namedGroups.map((g) => `${g.category} (${g.itemCount})`).join(" · "));
    lines.push("");
  }

  for (const catGroup of groups) {
    if (catGroup.category) {
      const noun = catGroup.itemCount === 1 ? "item" : "items";
      const header = `[${catGroup.category.toUpperCase()}] (${catGroup.itemCount} ${noun})`;
      lines.push(header);
      lines.push("-".repeat(Math.min(60, header.length)));
      lines.push("");
    }
    for (const feedGroup of catGroup.feeds) {
      lines.push(`## ${feedGroup.feedTitle}`);
      for (const item of feedGroup.items) {
        const safeUrl = resolveSafeUrl(item.url) ?? "";
        const metaParts: string[] = [];
        if (item.author) metaParts.push(item.author);
        const ts = item.published_at ?? item.fetched_at;
        if (ts) metaParts.push(formatLocalDateTime(ts, input.timezone));

        lines.push(`- ${item.title}`);
        if (metaParts.length > 0) {
          lines.push(`  ${metaParts.join(" · ")}`);
        }
        if (item.summary) {
          lines.push(`  ${item.summary}`);
        }
        if (safeUrl) {
          lines.push(`  ${safeUrl}`);
        }
        lines.push("");
      }
    }
  }

  if (input.overflowCount > 0) {
    const noun = input.overflowCount === 1 ? "item" : "items";
    lines.push(`+ ${input.overflowCount} more ${noun} queued for the next digest`);
    lines.push("");
  }

  if (input.feedErrors.length > 0) {
    lines.push("Feed Errors");
    lines.push("-----------");
    for (const err of input.feedErrors) {
      const detail = err.last_error ? ` — ${err.last_error}` : "";
      lines.push(`- ${err.title} (${err.consecutive_errors} consecutive errors)${detail}`);
    }
    lines.push("");
  }

  const footerMeta = digestGroup !== "main"
    ? `Group: ${digestGroup} · Bucket: ${input.cadenceHours}h · Slot: ${input.slotKey}`
    : `Bucket: ${input.cadenceHours}h · Slot: ${input.slotKey}`;
  lines.push(footerMeta);
  return lines.join("\n").trimEnd() + "\n";
}

function renderHtml(input: BuildDigestInput, groups: CategoryGroup[]): string {
  const dateLabel = escapeHtml(formatLocalDate(input.nowSec, input.timezone));
  const digestGroup = input.digestGroup?.trim() || "main";
  const groupHtml = digestGroup !== "main" ? ` &middot; ${escapeHtml(digestGroup)}` : "";
  const partHtml = input.part && input.part.total > 1 ? ` [${input.part.index}/${input.part.total}]` : "";
  const heading = `feedpost${groupHtml} &middot; ${input.cadenceHours}h digest${partHtml}`;

  const sectionsHtml: string[] = [];

  const namedGroups = groups.filter((g) => g.category);
  const overviewHtml =
    namedGroups.length > 0
      ? `<div style="margin:0 0 18px 0;padding:8px 12px;border-radius:6px;background:rgba(2,132,199,0.08);font-size:12px;line-height:1.5;">` +
        namedGroups
          .map(
            (g) =>
              `<span style="white-space:nowrap;"><strong>${escapeHtml(g.category)}</strong> (${g.itemCount})</span>`,
          )
          .join(` &nbsp;&middot;&nbsp; `) +
        `</div>`
      : "";

  for (const catGroup of groups) {
    if (catGroup.category) {
      const noun = catGroup.itemCount === 1 ? "item" : "items";
      sectionsHtml.push(
        `<div style="margin:24px 0 10px 0;padding:7px 12px;border-left:4px solid #0284c7;background:rgba(2,132,199,0.08);border-radius:0 6px 6px 0;">` +
          `<span style="font-size:13px;font-weight:700;letter-spacing:0.05em;text-transform:uppercase;">${escapeHtml(catGroup.category)}</span>` +
          `<span style="font-size:12px;opacity:0.7;"> &middot; ${catGroup.itemCount} ${noun}</span>` +
          `</div>`,
      );
    }

    for (const feedGroup of catGroup.feeds) {
      const itemRows: string[] = [];
      for (const item of feedGroup.items) {
        const safeUrl = resolveSafeUrl(item.url);
        const safeTitle = escapeHtml(item.title);
        const titleHtml = safeUrl
          ? `<a href="${escapeHtml(safeUrl)}" style="color:#0284c7;text-decoration:none;font-weight:600;font-size:15px;line-height:1.35;">${safeTitle}</a>`
          : `<span style="font-weight:600;font-size:15px;line-height:1.35;">${safeTitle}</span>`;

        const metaParts: string[] = [];
        if (item.author) metaParts.push(escapeHtml(item.author));
        const ts = item.published_at ?? item.fetched_at;
        if (ts) metaParts.push(escapeHtml(formatLocalDateTime(ts, input.timezone)));

        const metaHtml =
          metaParts.length > 0
            ? `\n  <div style="margin:3px 0 0 0;font-size:12px;opacity:0.68;">${metaParts.join(" &middot; ")}</div>`
            : "";

        const summaryHtml = item.summary
          ? `\n  <div style="margin:5px 0 0 0;font-size:13.5px;line-height:1.5;opacity:0.88;">${escapeHtml(item.summary)}</div>`
          : "";

        itemRows.push(
          `<div style="margin:0 0 14px 0;padding:0;">\n  ${titleHtml}${metaHtml}${summaryHtml}\n</div>`,
        );
      }

      sectionsHtml.push(
        [
          `<section style="margin:0 0 18px 0;padding:14px 16px;border:1px solid rgba(128,128,128,0.22);border-radius:8px;">`,
          `<h2 style="margin:0 0 12px 0;padding:0 0 6px 0;border-bottom:1px solid rgba(128,128,128,0.18);font-size:14px;font-weight:700;">${escapeHtml(feedGroup.feedTitle)}</h2>`,
          itemRows.join("\n"),
          `</section>`,
        ].join("\n"),
      );
    }
  }

  const overflowHtml =
    input.overflowCount > 0
      ? `<p style="margin:12px 0 0 0;font-size:13px;font-style:italic;opacity:0.78;">+ ${input.overflowCount} more ${input.overflowCount === 1 ? "item" : "items"} queued for the next digest</p>`
      : "";

  const errorsHtml =
    input.feedErrors.length > 0
      ? [
          `<section style="margin:20px 0 0 0;padding:12px 14px;border:1px solid rgba(220,38,38,0.35);border-radius:8px;">`,
          `<h3 style="margin:0 0 8px 0;font-size:13px;font-weight:700;color:#dc2626;">Feed Errors</h3>`,
          `<ul style="margin:0;padding-left:18px;font-size:12.5px;line-height:1.5;">`,
          ...input.feedErrors.map((err) => {
            const detail = err.last_error ? ` &mdash; ${escapeHtml(err.last_error)}` : "";
            return `<li><strong>${escapeHtml(err.title)}</strong> (${err.consecutive_errors} consecutive errors)${detail}</li>`;
          }),
          `</ul>`,
          `</section>`,
        ].join("\n")
      : "";

  return [
    `<!doctype html>`,
    `<html lang="en">`,
    `<head>`,
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width,initial-scale=1">`,
    `<meta name="color-scheme" content="light dark">`,
    `</head>`,
    `<body style="margin:0;padding:16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;line-height:1.45;">`,
    `<div style="max-width:640px;margin:0 auto;">`,
    `<header style="margin:0 0 18px 0;padding-bottom:10px;border-bottom:2px solid #0284c7;">`,
    `<div style="font-size:18px;font-weight:700;">${heading}</div>`,
    `<div style="margin-top:2px;font-size:12.5px;opacity:0.7;">${dateLabel} &middot; ${input.items.length} ${input.items.length === 1 ? "item" : "items"}</div>`,
    `</header>`,
    ...(overviewHtml ? [overviewHtml] : []),
    ...sectionsHtml,
    ...(overflowHtml ? [overflowHtml] : []),
    ...(errorsHtml ? [errorsHtml] : []),
    `<footer style="margin:24px 0 0 0;padding-top:10px;border-top:1px solid rgba(128,128,128,0.2);font-size:11.5px;opacity:0.6;">`,
    digestGroup !== "main"
      ? `Group: ${escapeHtml(digestGroup)} &middot; Bucket: ${input.cadenceHours}h &middot; Slot: ${escapeHtml(input.slotKey)}`
      : `Bucket: ${input.cadenceHours}h &middot; Slot: ${escapeHtml(input.slotKey)}`,
    `</footer>`,
    `</div>`,
    `</body>`,
    `</html>`,
  ].join("\n");
}

export function buildDigestMessage(input: BuildDigestInput): DigestMessage {
  const digestGroup = input.digestGroup?.trim() || "main";
  const groups = groupItems(input.items);
  const subject = buildDigestSubject(
    input.cadenceHours,
    input.items,
    input.feedErrors,
    input.timezone,
    input.nowSec,
    digestGroup,
    input.part,
  );
  const fromName = stripHeaderCrlf(input.senderName) || "feedpost";
  const safeGroup = digestGroup.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "main";
  const listId =
    digestGroup !== "main"
      ? `<${safeGroup}-${input.cadenceHours}h.feedpost.local>`
      : `<bucket-${input.cadenceHours}h.feedpost.local>`;
  const safeSlot = input.slotKey.replace(/[^a-zA-Z0-9._-]/g, "-");
  const partSuffix = input.part && input.part.total > 1 ? `-p${input.part.index}` : "";
  const senderDomain = input.senderAddress.split("@")[1] || "feedpost.local";
  const messageId =
    digestGroup !== "main"
      ? `<${safeGroup}-${safeSlot}${partSuffix}.${input.nowSec}@${senderDomain}>`
      : `<${safeSlot}${partSuffix}.${input.nowSec}@${senderDomain}>`;

  return {
    fromName,
    fromAddress: stripHeaderCrlf(input.senderAddress),
    toAddress: stripHeaderCrlf(input.recipientAddress),
    subject,
    text: renderPlainText(input, groups),
    html: renderHtml(input, groups),
    listId,
    messageId,
    date: new Date(input.nowSec * 1000),
  };
}

export function buildRawMime(msg: DigestMessage): string {
  const mime = createMimeMessage();
  mime.setSender({
    name: stripHeaderCrlf(msg.fromName),
    addr: stripHeaderCrlf(msg.fromAddress),
  });
  mime.setRecipient(stripHeaderCrlf(msg.toAddress));
  mime.setSubject(stripHeaderCrlf(msg.subject));
  mime.setHeader("Auto-Submitted", "auto-generated");
  mime.setHeader("List-Id", stripHeaderCrlf(msg.listId));
  mime.setHeader("Message-ID", stripHeaderCrlf(msg.messageId));
  mime.setHeader("Date", msg.date.toUTCString().replace(/GMT|UTC/gi, "+0000"));
  mime.addMessage({
    contentType: "text/plain",
    encoding: "quoted-printable",
    data: encodeQuotedPrintable(msg.text),
  });
  mime.addMessage({
    contentType: "text/html",
    encoding: "quoted-printable",
    data: encodeQuotedPrintable(msg.html),
  });
  return mime.asRaw();
}
