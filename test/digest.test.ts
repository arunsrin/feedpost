import { describe, expect, it } from "vitest";
import { buildDigestMessage, buildRawMime } from "../src/digest.js";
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

    // HTML safety
    expect(msg.html).not.toContain("<script>");
    expect(msg.html).toContain("&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;");
    expect(msg.html).not.toContain("javascript:alert(1)");
    expect(msg.html).toContain("+ 5 more items queued for the next digest");
    expect(msg.html).toContain("Feed Errors");
    expect(msg.html).toContain("Broken Feed");

    // Plain text fallback
    expect(msg.text).toContain("[TECH/AI]");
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
});
