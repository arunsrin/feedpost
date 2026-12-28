import { describe, expect, it } from "vitest";
import { buildDigestMessage, buildRawMime, encodeQuotedPrintable } from "../src/digest.js";
import type { UnsentItemRow } from "../src/types.js";

const nowSec = Math.floor(Date.parse("2026-12-27T14:00:00+05:30") / 1000);

const sampleItems: UnsentItemRow[] = [
  {
    id: "i1",
    feed_id: "simon",
    feed_title: "Simon Willison\r\nInjected",
    feed_category: "tech/ai",
    url: "https://simonwillison.net/2026/dec/27/test/",
    title: "<script>alert('xss')</script> Post Title",
    author: "Simon",
    summary: "Summary with <b>tags</b> & quotes.",
    published_at: nowSec - 600,
    fetched_at: nowSec - 300,
  },
  {
    id: "i2",
    feed_id: "cf",
    feed_title: "Cloudflare Blog",
    feed_category: "tech",
    url: "javascript:alert(1)",
    title: "Unsafe Link Item",
    author: null,
    summary: null,
    published_at: null,
    fetched_at: nowSec - 200,
  },
];

describe("digest builder & MIME assembly", () => {
  it("escapes XSS, strips CR/LF from headers, groups by category/feed, and notes overflow + errors", () => {
    const msg = buildDigestMessage({
      cadenceHours: 6,
      slotKey: "6h:2026-12-27T14:00+05:30",
      items: sampleItems,
      overflowCount: 5,
      feedErrors: [
        {
          id: "broken",
          title: "Broken Feed",
          url: "https://broken.example.com/rss",
          consecutive_errors: 5,
          last_error: "HTTP 500",
        },
      ],
      timezone: "Asia/Kolkata",
      senderName: "feedpost\r\nBcc:evil@example.com",
      senderAddress: "digest@digest.example.com",
      recipientAddress: "reader@example.com",
      nowSec,
    });

    expect(msg.subject).toContain("[feedpost · 6h] 2 new items across 2 feeds");
    expect(msg.subject).not.toMatch(/[\r\n]/);
    expect(msg.fromName).not.toMatch(/[\r\n]/);
    expect(msg.listId).toBe("<bucket-6h.feedpost.local>");

    // HTML safety & category headers/overview
    expect(msg.html).not.toContain("<script>");
    expect(msg.html).toContain("&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;");
    expect(msg.html).not.toContain("javascript:alert(1)");
    expect(msg.html).toContain("border-left:4px solid #0284c7");
    expect(msg.html).toContain("<strong>tech/ai</strong> (1)");
    expect(msg.html).toContain("+ 5 more items queued for the next digest");
    expect(msg.html).toContain("Feed Errors");
    expect(msg.html).toContain("Broken Feed");

    // Plain text fallback
    expect(msg.text).toContain("tech (1) · tech/ai (1)");
    expect(msg.text).toContain("[TECH/AI] (1 item)");
    expect(msg.text).toContain("+ 5 more items queued for the next digest");
    expect(msg.text).toContain("Broken Feed (5 consecutive errors)");

    // Raw MIME multipart/alternative headers
    const raw = buildRawMime(msg);
    expect(raw).toContain("multipart/alternative");
    expect(raw).toContain("Auto-Submitted: auto-generated");
    expect(raw).toContain("List-Id: <bucket-6h.feedpost.local>");
    expect(raw).toContain("text/plain");
    expect(raw).toContain("text/html");
  });

  it("formats singular subject for 1 new item", () => {
    const msg = buildDigestMessage({
      cadenceHours: 4,
      slotKey: "4h:2026-12-27T12:00+05:30",
      items: [sampleItems[1]!],
      overflowCount: 0,
      feedErrors: [],
      timezone: "Asia/Kolkata",
      senderName: "feedpost",
      senderAddress: "digest@digest.example.com",
      recipientAddress: "reader@example.com",
      nowSec,
    });

    expect(msg.subject).toBe("[feedpost · 4h] 1 new item — Cloudflare Blog");
  });

  it("labels non-main digest groups distinctly in subject, heading, List-Id, and Message-ID", () => {
    const msg = buildDigestMessage({
      cadenceHours: 6,
      digestGroup: "extra",
      slotKey: "6h:2026-12-27T14:00+05:30",
      items: [sampleItems[1]!],
      overflowCount: 0,
      feedErrors: [],
      timezone: "Asia/Kolkata",
      senderName: "feedpost",
      senderAddress: "digest@digest.example.com",
      recipientAddress: "reader@example.com",
      nowSec,
    });

    expect(msg.subject).toBe("[feedpost · extra · 6h] 1 new item — Cloudflare Blog");
    expect(msg.listId).toBe("<extra-6h.feedpost.local>");
    expect(msg.messageId).toContain("<extra-");
    expect(msg.text).toContain("feedpost · extra · 6h digest");
    expect(msg.html).toContain("feedpost &middot; extra &middot; 6h digest");
  });

  it("formats multi-part pagination labels and distinct Message-IDs", () => {
    const p1 = buildDigestMessage({
      cadenceHours: 6,
      digestGroup: "extra",
      slotKey: "6h:2026-12-28T14:00+05:30",
      part: { index: 1, total: 2 },
      items: [sampleItems[1]!],
      overflowCount: 0,
      feedErrors: [],
      timezone: "Asia/Kolkata",
      senderName: "feedpost",
      senderAddress: "digest@digest.example.com",
      recipientAddress: "reader@example.com",
      nowSec,
    });
    const p2 = buildDigestMessage({
      cadenceHours: 6,
      digestGroup: "extra",
      slotKey: "6h:2026-12-28T14:00+05:30",
      part: { index: 2, total: 2 },
      items: [sampleItems[1]!],
      overflowCount: 0,
      feedErrors: [],
      timezone: "Asia/Kolkata",
      senderName: "feedpost",
      senderAddress: "digest@digest.example.com",
      recipientAddress: "reader@example.com",
      nowSec,
    });

    expect(p1.subject).toBe("[feedpost · extra · 6h] [1/2] 1 new item — Cloudflare Blog");
    expect(p2.subject).toBe("[feedpost · extra · 6h] [2/2] 1 new item — Cloudflare Blog");
    expect(p1.messageId).not.toBe(p2.messageId);
    expect(p1.text).toContain("[1/2]");
    expect(p2.html).toContain("[2/2]");
  });

  it("emits RFC 5322 quoted-printable UTF-8 MIME with all lines <= 998 bytes on a 40-item digest", () => {
    const fortyItems: UnsentItemRow[] = Array.from({ length: 40 }, (_, i) => ({
      id: `item-${i}`,
      feed_id: `feed-${i % 8}`,
      feed_title: `Feed ${i % 8} — Notes · Tech`,
      feed_category: "Subscriptions",
      url: `https://example.com/posts/${i}?utm_source=test`,
      title: `Post #${i}: UTF-8 “smart quotes” & café — long heading ${"word ".repeat(6)}`,
      author: "Author Name",
      summary: `Summary ${i} with non-ASCII chars: — · … “quoted” café résumé.`,
      published_at: nowSec - i * 60,
      fetched_at: nowSec - i * 30,
    }));

    const msg = buildDigestMessage({
      cadenceHours: 6,
      slotKey: "6h:2026-12-27T14:00+05:30",
      items: fortyItems,
      overflowCount: 0,
      feedErrors: [],
      timezone: "Asia/Kolkata",
      senderName: "feedpost",
      senderAddress: "digest@digest.example.com",
      recipientAddress: "reader@example.com",
      nowSec,
    });

    const raw = buildRawMime(msg);
    expect(raw).toContain("Content-Transfer-Encoding: quoted-printable");
    expect(raw).toContain("\r\n");
    expect(raw).toContain("+0000");

    const lines = raw.split("\r\n");
    for (const line of lines) {
      expect(new TextEncoder().encode(line).byteLength).toBeLessThanOrEqual(998);
    }

    // Direct quoted-printable encoder keeps lines <= 76 octets
    const encoded = encodeQuotedPrintable("café — “smart quotes” = test " + "a".repeat(120));
    for (const qpLine of encoded.split("\r\n")) {
      expect(qpLine.length).toBeLessThanOrEqual(76);
    }
  });
});
