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
    expect(feed.items[0]!.title).toBe("Hello <World> & Friends");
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

  it("parses RSS 1.0 (RDF) where <item> elements are siblings of <channel>", () => {
    const rdf = `<?xml version="1.0" encoding="UTF-8"?>
      <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
        <channel rdf:about="https://rdf.example.com/">
          <title>RDF Sample</title>
          <link>https://rdf.example.com/</link>
        </channel>
        <item rdf:about="https://rdf.example.com/1">
          <title>First RDF Item</title>
          <link>https://rdf.example.com/1</link>
          <description>Hello from RSS 1.0</description>
          <dc:date>2026-12-27T01:00:00Z</dc:date>
        </item>
      </rdf:RDF>`;
    const parsed = parseFeed(rdf, "https://rdf.example.com/rss.rdf", "application/rdf+xml");
    expect(parsed.format).toBe("rss");
    expect(parsed.title).toBe("RDF Sample");
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0]!.title).toBe("First RDF Item");
    expect(parsed.items[0]!.summary).toBe("Hello from RSS 1.0");
  });

  it("handles self-closing tags and CDATA containing literal </item> / </entry>", () => {
    const atom = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Edge Cases</title>
        <entry>
          <id>e1</id>
          <title>Entry One</title>
          <link href="https://edge.example.com/1"/>
          <author/>
          <summary/>
          <content type="html"><![CDATA[<p>Discussing literal &lt;/entry&gt; and </entry> inside CDATA</p>]]></content>
        </entry>
        <entry>
          <id>e2</id>
          <title>Entry Two</title>
          <link href="https://edge.example.com/2"/>
          <summary type="html">&lt;p&gt;Using List&amp;lt;T&amp;gt; and a &amp;lt; b&lt;/p&gt;</summary>
        </entry>
      </feed>`;
    const parsed = parseFeed(atom, "https://edge.example.com/feed.xml", "application/atom+xml");
    expect(parsed.items).toHaveLength(2);
    expect(parsed.items[0]!.title).toBe("Entry One");
    expect(parsed.items[0]!.author).toBeNull();
    expect(parsed.items[0]!.summary).toContain("</entry>");
    expect(parsed.items[1]!.title).toBe("Entry Two");
    expect(parsed.items[1]!.summary).toContain("List<T>");
    expect(parsed.items[1]!.summary).toContain("a < b");
  });

  it("rejects HTML error pages even if they mention <channel> or <feed>", () => {
    const html = `<!doctype html><html><body><p>Check out our <channel> info</p></body></html>`;
    expect(() => parseFeed(html, "https://err.example.com/rss", "text/html")).toThrow(/HTML page/);
  });

  it("drops unclosed <script> text in summaries instead of leaking it", () => {
    const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>XSS</title><item>
      <title>Test</title><link>https://xss.example.com/1</link>
      <description><![CDATA[<p>Safe intro.</p><script>window.evil='leak';]]></description>
    </item></channel></rss>`;
    const parsed = parseFeed(rss, "https://xss.example.com/rss", "application/rss+xml");
    expect(parsed.items[0]!.summary).toBe("Safe intro.");
    expect(parsed.items[0]!.summary).not.toContain("evil");
  });

  it("parses complete items from prefix-truncated RSS/Atom XML and drops partial trailing item", () => {
    const truncatedRss = `<?xml version="1.0"?><rss version="2.0"><channel><title>Big Substack</title>
      <item><title>Newest One</title><link>https://big.example.com/1</link><description>Full essay 1</description></item>
      <item><title>Second One</title><link>https://big.example.com/2</link><description>Full essay 2</description></item>
      <item><title>Truncated Three</title><link>https://big.example.com/3</link><description>Cut off mid`;

    const parsed = parseFeed(truncatedRss, "https://big.example.com/feed", "application/rss+xml", 320, {
      truncated: true,
    });
    expect(parsed.title).toBe("Big Substack");
    expect(parsed.items).toHaveLength(2);
    expect(parsed.items[0]!.title).toBe("Newest One");
    expect(parsed.items[1]!.title).toBe("Second One");

    // Truncated with 0 complete items throws
    const noCompleteItems = `<?xml version="1.0"?><rss version="2.0"><channel><title>Huge Single</title>
      <item><title>Cut off</title><description>Still going`;
    expect(() =>
      parseFeed(noCompleteItems, "https://big.example.com/feed", "application/rss+xml", 320, {
        truncated: true,
      }),
    ).toThrow(/no usable complete items/);

    // Truncated Atom 1.0 parses complete entries and drops trailing partial entry
    const truncatedAtom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Big Atom</title>
      <entry><id>a1</id><title>Atom 1</title><link href="https://big.example.com/a1"/><summary>One</summary></entry>
      <entry><id>a2</id><title>Atom 2</title><link href="https://big.example.com/a2"/><summary>Cut off`;
    const atomParsed = parseFeed(truncatedAtom, "https://big.example.com/atom.xml", "application/atom+xml", 320, {
      truncated: true,
    });
    expect(atomParsed.title).toBe("Big Atom");
    expect(atomParsed.items).toHaveLength(1);
    expect(atomParsed.items[0]!.title).toBe("Atom 1");

    // Truncated Atom with 0 complete entries throws
    expect(() =>
      parseFeed(`<feed xmlns="http://www.w3.org/2005/Atom"><title>Empty</title><entry><title>Cut`, "https://big.example.com/atom.xml", "application/atom+xml", 320, {
        truncated: true,
      }),
    ).toThrow(/no usable complete entries/);

    // Truncated XML where complete items exist but all are filtered out throws fail-closed
    const allFiltered = `<rss version="2.0"><channel><title>Bad Links</title>
      <item><title>Bad</title><link>javascript:alert(1)</link></item>
      <item><title>Cut off`;
    expect(() =>
      parseFeed(allFiltered, "https://big.example.com/feed", "application/rss+xml", 320, {
        truncated: true,
      }),
    ).toThrow(/no usable complete items/);

    // Truncated JSON throws
    expect(() =>
      parseFeed('{"version":"1.1","items":[{"id":"1"', "https://big.example.com/feed.json", "application/json", 320, {
        truncated: true,
      }),
    ).toThrow(/JSON feed exceeds/);

    // maxItems cap stops early on both RSS and JSON feeds
    const manyItems = Array.from(
      { length: 60 },
      (_, i) => `<item><title>Item ${i}</title><link>https://many.example.com/${i}</link></item>`,
    ).join("");
    const capped = parseFeed(
      `<rss version="2.0"><channel><title>Many</title>${manyItems}</channel></rss>`,
      "https://many.example.com/rss",
      "application/rss+xml",
      320,
      { maxItems: 50 },
    );
    expect(capped.items).toHaveLength(50);

    const manyJson = JSON.stringify({
      version: "https://jsonfeed.org/version/1.1",
      title: "Many JSON",
      items: Array.from({ length: 60 }, (_, i) => ({
        id: String(i),
        url: `https://many.example.com/${i}`,
        title: `Item ${i}`,
      })),
    });
    const cappedJson = parseFeed(manyJson, "https://many.example.com/feed.json", "application/feed+json", 320, {
      maxItems: 50,
    });
    expect(cappedJson.items).toHaveLength(50);
  });
});
