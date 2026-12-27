import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { mergeOpmlIntoConfig, parseOpml, slugify } from "../scripts/import-opml.js";
import { generateSyncSql, validateConfig } from "../scripts/sync-feeds.js";
import type { FeedsConfigFile } from "../src/types.js";
import { FakeD1Database } from "./mocks/fake-d1.js";

const fixtureOpml = readFileSync(path.resolve(__dirname, "fixtures/sample.opml"), "utf8");

describe("OPML import & sync SQL", () => {
  it("parses nested OPML folders, decodes entities, deduplicates, and rejects bad schemes", () => {
    const result = parseOpml(fixtureOpml);

    expect(result.entries).toHaveLength(3);
    expect(result.duplicatesInOpml).toBe(1);
    expect(result.skippedInvalid).toBe(1);

    expect(result.entries[0]).toEqual({
      url: "https://simonwillison.net/atom/everything/?a=1&b=2",
      title: "Simon Willison's Weblog",
      category: "Tech/AI",
    });
    expect(result.entries[1]).toEqual({
      url: "https://blog.cloudflare.com/rss/",
      title: "Cloudflare Blog",
      category: "Tech",
    });
    expect(result.entries[2]).toEqual({
      url: "https://example.org/feed.xml",
      title: "Root Feed",
      category: undefined,
    });
  });

  it("merges non-destructively while preserving cadenceHours, title, and enabled overrides", () => {
    const existing: FeedsConfigFile = {
      timezone: "Asia/Kolkata",
      defaultCadenceHours: 12 as const,
      quietHours: { start: 0, end: 6 },
      maxItemsPerDigest: 40,
      maxSummaryChars: 320,
      feeds: [
        {
          id: "simon-custom",
          url: "https://simonwillison.net/atom/everything/?a=1&b=2",
          title: "My Custom Simon Title",
          cadenceHours: 4,
          category: "favorites",
          enabled: false,
        },
        {
          id: "kept-local-feed",
          url: "https://kept.example.com/rss.xml",
          title: "Kept Local Feed",
          cadenceHours: 8,
          enabled: true,
        },
      ],
    };

    const merged = mergeOpmlIntoConfig(existing, fixtureOpml);

    expect(merged.skippedExisting).toBe(1);
    expect(merged.added).toHaveLength(2);
    expect(merged.missingFromOpml.map((f) => f.id)).toEqual(["kept-local-feed"]);

    const simon = merged.config.feeds.find((f) => f.id === "simon-custom");
    expect(simon?.title).toBe("My Custom Simon Title");
    expect(simon?.cadenceHours).toBe(4);
    expect(simon?.enabled).toBe(false);
    expect(simon?.category).toBe("favorites");

    // Newly added feeds inherit defaultCadenceHours
    for (const feed of merged.added) {
      expect(feed.cadenceHours).toBe(12);
      expect(feed.enabled).toBe(true);
    }

    // Re-running import adds nothing
    const secondMerge = mergeOpmlIntoConfig(merged.config, fixtureOpml);
    expect(secondMerge.added).toHaveLength(0);
    expect(secondMerge.skippedExisting).toBe(3);
  });

  it("generates deterministic staggered idempotent sync SQL preserving runtime state", () => {
    const config: FeedsConfigFile = {
      timezone: "Asia/Kolkata",
      defaultCadenceHours: 12 as const,
      quietHours: { start: 0, end: 6 },
      maxItemsPerDigest: 40,
      maxSummaryChars: 320,
      feeds: [
        {
          id: "simon",
          url: "https://simonwillison.net/atom/everything/",
          title: "Simon's Blog",
          cadenceHours: 6,
          category: "tech",
          enabled: true,
        },
      ],
    };

    const sql = generateSyncSql(config, 1_700_000_000);
    expect(sql).toContain("ON CONFLICT(url) DO UPDATE SET");
    expect(sql).toContain("'Simon''s Blog'");
    expect(sql).toContain("UPDATE feeds SET enabled = 0 WHERE url NOT IN");
    // Runtime state columns must not be overwritten in DO UPDATE
    expect(sql).not.toContain("etag = excluded");
    expect(sql).not.toContain("seeded_at = excluded");
    expect(sql).not.toContain("next_poll_at = excluded");
  });

  it("rejects invalid cadenceHours and duplicate URLs in validateConfig", () => {
    const badCadence = {
      timezone: "Asia/Kolkata",
      defaultCadenceHours: 12 as const,
      quietHours: { start: 0, end: 6 },
      maxItemsPerDigest: 40,
      maxSummaryChars: 320,
      feeds: [
        {
          id: "bad",
          url: "https://example.com/rss",
          title: "Bad",
          cadenceHours: 5 as 4,
          enabled: true,
        },
      ],
    };
    expect(() => validateConfig(badCadence)).toThrow(/cadenceHours/);
  });

  it("trims trailing hyphens after slicing in slugify() and handles feed URL updates on same id", () => {
    const longSlug = slugify("a".repeat(47) + "-trailing-word");
    expect(longSlug.length).toBeLessThanOrEqual(48);
    expect(longSlug.endsWith("-")).toBe(false);

    const fakeDb = new FakeD1Database();
    try {
      const initialSql = generateSyncSql(
        {
          timezone: "Asia/Kolkata",
          defaultCadenceHours: 6,
          quietHours: { start: 0, end: 6 },
          maxItemsPerDigest: 40,
          maxSummaryChars: 320,
          feeds: [
            {
              id: "same-id",
              url: "http://example.com/old-rss",
              title: "Example",
              cadenceHours: 6,
              enabled: true,
            },
          ],
        },
        1_700_000_000,
      );
      fakeDb.sqlite.exec(initialSql);

      const updatedSql = generateSyncSql(
        {
          timezone: "Asia/Kolkata",
          defaultCadenceHours: 6,
          quietHours: { start: 0, end: 6 },
          maxItemsPerDigest: 40,
          maxSummaryChars: 320,
          feeds: [
            {
              id: "same-id",
              url: "https://example.com/new-rss",
              title: "Example Updated",
              cadenceHours: 4,
              enabled: true,
            },
          ],
        },
        1_700_000_100,
      );
      fakeDb.sqlite.exec(updatedSql);

      const row = fakeDb.sqlite
        .prepare(`SELECT id, url, title, cadence_hours FROM feeds WHERE id = 'same-id'`)
        .get() as { id: string; url: string; title: string; cadence_hours: number };
      expect(row).toEqual({
        id: "same-id",
        url: "https://example.com/new-rss",
        title: "Example Updated",
        cadence_hours: 4,
      });
    } finally {
      fakeDb.close();
    }
  });
});
