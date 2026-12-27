import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseFeed } from "../src/parser.js";
import { canonicalizeUrl, truncateText } from "../src/sanitize.js";

const rss2Xml = readFileSync(path.resolve(__dirname, "fixtures/rss2.xml"), "utf8");
const atom1Xml = readFileSync(path.resolve(__dirname, "fixtures/atom1.xml"), "utf8");
const jsonFeedRaw = readFileSync(path.resolve(__dirname, "fixtures/jsonfeed.json"), "utf8");
const malformedXml = readFileSync(path.resolve(__dirname, "fixtures/malformed.xml"), "utf8");

describe("parseFeed", () => {
  it("parses RSS 2.0 with CDATA, entities, relative URLs, and rejects javascript: links", () => {
    const feed = parseFeed(rss2Xml, "https://example.com/rss.xml", "application/rss+xml", 320);

    expect(feed.format).toBe("rss");
    expect(feed.title).toBe("Example Tech & Notes");
    // javascript: item skipped
    expect(feed.items).toHaveLength(2);

    expect(feed.items[0]!.guid).toBe("post-1");
    expect(feed.items[0]!.author).toBe("Arun");
    expect(feed.items[0]!.summary).toContain("great post");
    expect(feed.items[0]!.summary).toContain("“smart quotes”");
    expect(feed.items[0]!.summary).not.toContain("alert(1)");
    expect(feed.items[0]!.publishedAt).toBe(Math.floor(Date.parse("2026-12-27T02:30:00Z") / 1000));

    expect(feed.items[1]!.url).toBe("https://example.com/posts/relative-one");
    expect(feed.items[1]!.summary).toBe("Content encoded fallback summary here.");
  });

  it("parses Atom 1.0 preferring alternate text/html link and resolving relative href", () => {
    const feed = parseFeed(atom1Xml, "https://atom.example.com/feed.xml", "application/atom+xml", 320);

    expect(feed.format).toBe("atom");
    expect(feed.title).toBe("Simon's Atom Feed");
    expect(feed.items).toHaveLength(2);

    expect(feed.items[0]!.url).toBe("https://atom.example.com/entries/1");
    expect(feed.items[0]!.title).toBe("Exploring & Building with Workers");
    expect(feed.items[0]!.author).toBe("Jane Doe");
    expect(feed.items[0]!.summary).toBe("Atom summary with entities — clean!");

    expect(feed.items[1]!.url).toBe("https://atom.example.com/entries/2");
    expect(feed.items[1]!.summary).toBe("Plain content text fallback.");
  });

  it("parses JSON Feed 1.1 and skips unsafe schemes", () => {
    const feed = parseFeed(jsonFeedRaw, "https://json.example.com/feed.json", "application/feed+json", 320);

    expect(feed.format).toBe("json");
    expect(feed.title).toBe("JSON Feed Sample");
    expect(feed.items).toHaveLength(2);

    expect(feed.items[0]!.author).toBe("Alice, Bob");
    expect(feed.items[1]!.url).toBe("https://json.example.com/posts/two");
    expect(feed.items[1]!.summary).toBe("Paragraph with HTML content.");
  });

  it("throws on malformed XML or empty response", () => {
    expect(() => parseFeed(malformedXml, "https://broken.example.com/rss", "application/xml")).toThrow(
      /Malformed RSS XML/,
    );
    expect(() => parseFeed("   ", "https://empty.example.com/rss", "application/xml")).toThrow(
      /Empty feed/,
    );
  });

  it("canonicalizes URLs stripping tracking params and fragments", () => {
    expect(
      canonicalizeUrl("https://EXAMPLE.com/post?utm_source=rss&keep=1&fbclid=abc#section"),
    ).toBe("https://example.com/post?keep=1");
  });

  it("truncates long summaries cleanly at word boundaries", () => {
    const out = truncateText("one two three four five six seven eight", 18);
    expect(out.length).toBeLessThanOrEqual(18);
    expect(out.endsWith("…")).toBe(true);
  });
});
