import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleFetch, runScheduledTick } from "../src/index.js";
import type { Mailer } from "../src/mailer.js";
import type { DigestMessage, Env } from "../src/types.js";
import { FakeD1Database } from "./mocks/fake-d1.js";

function istToUnix(dateStr: string): number {
  return Math.floor(Date.parse(`${dateStr}+05:30`) / 1000);
}

function makeRss(feedTitle: string, items: Array<{ id: string; title: string; url: string }>): string {
  const body = items
    .map(
      (it) =>
        `<item><guid>${it.id}</guid><title>${it.title}</title><link>${it.url}</link><description>Body for ${it.title}</description></item>`,
    )
    .join("");
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>${feedTitle}</title>${body}</channel></rss>`;
}

class RecordingMailer implements Mailer {
  public sent: DigestMessage[] = [];
  public shouldFail = false;

  async sendDigest(msg: DigestMessage): Promise<void> {
    if (this.shouldFail) {
      throw new Error("Simulated send failure");
    }
    this.sent.push(msg);
  }
}

describe("end-to-end worker scheduled() & fetch()", () => {
  let fakeDb: FakeD1Database;
  let env: Env;
  let mailer: RecordingMailer;

  beforeEach(() => {
    fakeDb = new FakeD1Database();
    mailer = new RecordingMailer();
    env = {
      DB: fakeDb.asD1(),
      SEND_EMAIL: {
        send: async () => {},
      } as unknown as SendEmail,
      SENDER_ADDRESS: "digest@digest.example.com",
      RECIPIENT_ADDRESS: "reader@example.com",
      ADMIN_TOKEN: "secret-token",
      DIGEST_TIMEZONE: "Asia/Kolkata",
      DIGEST_OFFSET_HOURS: "8",
      QUIET_HOURS_START: "0",
      QUIET_HOURS_END: "6",
      SENDER_NAME: "feedpost",
      MAX_FEEDS_PER_TICK: "10",
      MAX_BODY_BYTES: "524288",
      MAX_ITEMS_PER_DIGEST: "40",
      MAX_SUMMARY_CHARS: "320",
    };
  });

  afterEach(() => {
    fakeDb.close();
  });

  it("seeds 100 feeds across ticks with 0 backfill emails, then routes new items per bucket without duplicates", async () => {
    const startSec = istToUnix("2026-12-27T08:00:00");
    const feedPayloads = new Map<string, string>();

    const insertStmt = fakeDb.sqlite.prepare(
      `INSERT INTO feeds (id, url, title, category, cadence_hours, enabled, next_poll_at)
       VALUES (?, ?, ?, ?, ?, 1, 0)`,
    );

    const cadences = [4, 6, 8, 12] as const;
    for (let i = 0; i < 100; i++) {
      const id = `feed-${String(i).padStart(3, "0")}`;
      const url = `https://example.com/${id}/rss.xml`;
      const cadence = cadences[i % 4]!;
      insertStmt.run(id, url, `Feed ${i}`, "tech", cadence);
      feedPayloads.set(
        url,
        makeRss(`Feed ${i}`, [{ id: `${id}-seed-1`, title: "Old Post", url: `https://example.com/${id}/old` }]),
      );
    }

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      const xml = feedPayloads.get(url);
      if (!xml) return new Response("Not found", { status: 404 });
      return new Response(xml, { status: 200, headers: { "content-type": "application/rss+xml" } });
    };

    // 10 ticks x 10 feeds/tick seeds all 100 feeds
    for (let tick = 0; tick < 10; tick++) {
      const summary = await runScheduledTick(env, {
        nowSec: startSec + tick * 60, // avoid re-firing top of hour after tick 0
        fetchFn: mockFetch,
        mailer,
      });
      expect(summary.feedsPolled).toBe(10);
      expect(summary.feedsSeeded).toBe(10);
    }

    expect(mailer.sent).toHaveLength(0);
    const seededRow = fakeDb.sqlite.prepare(`SELECT COUNT(*) AS cnt FROM items WHERE sent_at IS NOT NULL`).get() as {
      cnt: number;
    };
    expect(seededRow.cnt).toBe(100);

    // Publish 1 new item on feed-000 (4h bucket) and 1 new item on feed-001 (6h bucket)
    feedPayloads.set(
      "https://example.com/feed-000/rss.xml",
      makeRss("Feed 0", [
        { id: "feed-000-seed-1", title: "Old Post", url: "https://example.com/feed-000/old" },
        { id: "feed-000-new-1", title: "New 4h Post", url: "https://example.com/feed-000/new" },
      ]),
    );
    feedPayloads.set(
      "https://example.com/feed-001/rss.xml",
      makeRss("Feed 1", [
        { id: "feed-001-seed-1", title: "Old Post", url: "https://example.com/feed-001/old" },
        { id: "feed-001-new-1", title: "New 6h Post", url: "https://example.com/feed-001/new" },
      ]),
    );

    // Force them due for polling at 12:00 IST (only 4h bucket due with offset=8!)
    const noonSec = istToUnix("2026-12-27T12:00:00");
    fakeDb.sqlite.exec(`UPDATE feeds SET next_poll_at = ${noonSec + 9999}`);
    fakeDb.sqlite.exec(`UPDATE feeds SET next_poll_at = ${noonSec} WHERE id IN ('feed-000', 'feed-001')`);

    const noonSummary = await runScheduledTick(env, {
      nowSec: noonSec,
      fetchFn: mockFetch,
      mailer,
    });

    expect(noonSummary.digestsSent).toHaveLength(1);
    expect(noonSummary.digestsSent[0]!.cadenceHours).toBe(4);
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]!.subject).toContain("[feedpost · 4h]");
    expect(mailer.sent[0]!.text).toContain("New 4h Post");
    expect(mailer.sent[0]!.text).not.toContain("New 6h Post");

    // Re-running the exact same slot sends 0 duplicate emails
    const dupSummary = await runScheduledTick(env, {
      nowSec: noonSec,
      fetchFn: mockFetch,
      mailer,
    });
    expect(dupSummary.digestsSent).toHaveLength(0);
    expect(mailer.sent).toHaveLength(1);

    // At 14:00 IST, 6h bucket fires and delivers New 6h Post
    const twoPmSec = istToUnix("2026-12-27T14:00:00");
    const twoPmSummary = await runScheduledTick(env, {
      nowSec: twoPmSec,
      fetchFn: mockFetch,
      mailer,
    });
    expect(twoPmSummary.digestsSent).toHaveLength(1);
    expect(twoPmSummary.digestsSent[0]!.cadenceHours).toBe(6);
    expect(mailer.sent[1]!.text).toContain("New 6h Post");
  });

  it("keeps items unsent (sent_at IS NULL) when SEND_EMAIL fails, then retries on next slot", async () => {
    const t0 = istToUnix("2026-12-27T08:00:00");
    fakeDb.sqlite
      .prepare(
        `INSERT INTO feeds (id, url, title, cadence_hours, enabled, seeded_at, next_poll_at)
         VALUES ('f1', 'https://example.com/f1', 'Feed One', 4, 1, ?, ?)`,
      )
      .run(t0 - 3600, t0 + 9999);
    fakeDb.sqlite
      .prepare(
        `INSERT INTO items (id, feed_id, url, title, fetched_at, sent_at)
         VALUES ('item-1', 'f1', 'https://example.com/1', 'Retry Me', ?, NULL)`,
      )
      .run(t0 - 60);

    mailer.shouldFail = true;
    const failRun = await runScheduledTick(env, { nowSec: t0, mailer });
    expect(failRun.digestsFailed).toHaveLength(1);

    const unsentCheck = fakeDb.sqlite.prepare(`SELECT sent_at FROM items WHERE id = 'item-1'`).get() as {
      sent_at: number | null;
    };
    expect(unsentCheck.sent_at).toBeNull();

    // Next 4h slot succeeds
    mailer.shouldFail = false;
    const retryRun = await runScheduledTick(env, {
      nowSec: istToUnix("2026-12-27T12:00:00"),
      mailer,
    });
    expect(retryRun.digestsSent).toHaveLength(1);
    expect(mailer.sent[0]!.text).toContain("Retry Me");

    const sentCheck = fakeDb.sqlite.prepare(`SELECT sent_at FROM items WHERE id = 'item-1'`).get() as {
      sent_at: number | null;
    };
    expect(sentCheck.sent_at).not.toBeNull();
  });

  it("reports a feed once when it hits 5 consecutive errors even with 0 new items", async () => {
    const t0 = istToUnix("2026-12-27T08:00:00");
    fakeDb.sqlite
      .prepare(
        `INSERT INTO feeds (id, url, title, cadence_hours, enabled, seeded_at, next_poll_at, consecutive_errors, last_error)
         VALUES ('bad', 'https://bad.example.com/rss', 'Bad Feed', 4, 1, ?, ?, 5, 'HTTP 503')`,
      )
      .run(t0 - 7200, t0 + 9999);

    const first = await runScheduledTick(env, { nowSec: t0, mailer });
    expect(first.digestsSent).toHaveLength(1);
    expect(mailer.sent[0]!.subject).toContain("1 feed error");
    expect(mailer.sent[0]!.text).toContain("Bad Feed");

    // Next slot should NOT repeat the already-notified error
    const second = await runScheduledTick(env, {
      nowSec: istToUnix("2026-12-27T12:00:00"),
      mailer,
    });
    expect(second.digestsSent).toHaveLength(0);
    expect(second.digestsSkipped[0]?.reason).toBe("empty");
  });

  it("protects /admin/run and keeps /health free of PII", async () => {
    const healthRes = await handleFetch(new Request("https://worker.example/health"), env);
    expect(healthRes.status).toBe(200);
    const healthJson = await healthRes.json();
    expect(Object.keys(healthJson as Record<string, unknown>).sort()).toEqual(["lastRunAt", "ok"]);

    const noAuth = await handleFetch(
      new Request("https://worker.example/admin/run", { method: "POST" }),
      env,
    );
    expect(noAuth.status).toBe(401);

    const badAuth = await handleFetch(
      new Request("https://worker.example/admin/run", {
        method: "POST",
        headers: { Authorization: "Bearer wrong" },
      }),
      env,
    );
    expect(badAuth.status).toBe(401);

    const disabledEnv = { ...env, ADMIN_TOKEN: undefined };
    const disabledRes = await handleFetch(
      new Request("https://worker.example/admin/run", {
        method: "POST",
        headers: { Authorization: "Bearer secret-token" },
      }),
      disabledEnv,
    );
    expect(disabledRes.status).toBe(404);

    const okRes = await handleFetch(
      new Request("https://worker.example/admin/run?dryRun=1", {
        method: "POST",
        headers: { Authorization: "Bearer secret-token" },
      }),
      env,
      { mailer },
    );
    expect(okRes.status).toBe(200);

    const badBucket = await handleFetch(
      new Request("https://worker.example/admin/run?bucket=5", {
        method: "POST",
        headers: { Authorization: "Bearer secret-token" },
      }),
      env,
      { mailer },
    );
    expect(badBucket.status).toBe(400);
  });

  it("resets error_notified_at after feed recovery and retains unsent items during 03:00 IST cleanup", async () => {
    const t0 = istToUnix("2026-12-27T08:00:00");
    fakeDb.sqlite
      .prepare(
        `INSERT INTO feeds (id, url, title, cadence_hours, enabled, seeded_at, next_poll_at, consecutive_errors, last_error, error_notified_at)
         VALUES ('rec', 'https://rec.example.com/rss', 'Recover Feed', 6, 1, ?, ?, 5, 'HTTP 500', ?)`,
      )
      .run(t0 - 10_000, t0, t0 - 3600);

    const mockFetch: typeof fetch = async () => new Response(null, { status: 304 });
    await runScheduledTick(env, { nowSec: t0, fetchFn: mockFetch, mailer });

    const recRow = fakeDb.sqlite
      .prepare(`SELECT consecutive_errors, error_notified_at, last_error FROM feeds WHERE id = 'rec'`)
      .get() as { consecutive_errors: number; error_notified_at: number | null; last_error: string | null };
    expect(recRow).toEqual({ consecutive_errors: 0, error_notified_at: null, last_error: null });

    // Retention test at 03:00 IST
    const cleanupSec = istToUnix("2026-12-28T03:00:00");
    const oldTs = cleanupSec - 100 * 24 * 3600;
    fakeDb.sqlite
      .prepare(`INSERT INTO items (id, feed_id, url, title, fetched_at, sent_at) VALUES ('old-sent', 'rec', 'https://rec.example.com/1', 'Old Sent', ?, ?)`)
      .run(oldTs, oldTs);
    fakeDb.sqlite
      .prepare(`INSERT INTO items (id, feed_id, url, title, fetched_at, sent_at) VALUES ('old-unsent', 'rec', 'https://rec.example.com/2', 'Old Unsent', ?, NULL)`)
      .run(oldTs);

    const cleanupRes = await runScheduledTick(env, { nowSec: cleanupSec, fetchFn: mockFetch, mailer });
    expect(cleanupRes.retentionRan).toBe(true);

    const remaining = fakeDb.sqlite
      .prepare(`SELECT id FROM items ORDER BY id`)
      .all() as Array<{ id: string }>;
    expect(remaining.map((r) => r.id)).toEqual(["old-unsent"]);
  });

  it("sends separate emails for 'main' and 'extra' digest groups on the same 6h slot", async () => {
    const slotSec = istToUnix("2026-12-28T14:00:00");
    fakeDb.sqlite
      .prepare(
        `INSERT INTO feeds (id, url, title, category, cadence_hours, digest_group, enabled, seeded_at, next_poll_at)
         VALUES ('m1', 'https://main.example.com/rss', 'Main Feed', 'Tech', 6, 'main', 1, ?, ?)`,
      )
      .run(slotSec - 3600, slotSec + 9999);
    fakeDb.sqlite
      .prepare(
        `INSERT INTO feeds (id, url, title, category, cadence_hours, digest_group, enabled, seeded_at, next_poll_at)
         VALUES ('e1', 'https://extra.example.com/rss', 'Extra Feed', 'Longform', 6, 'extra', 1, ?, ?)`,
      )
      .run(slotSec - 3600, slotSec + 9999);

    fakeDb.sqlite
      .prepare(
        `INSERT INTO items (id, feed_id, url, title, fetched_at, sent_at)
         VALUES ('mi1', 'm1', 'https://main.example.com/1', 'Important Post', ?, NULL)`,
      )
      .run(slotSec - 60);
    fakeDb.sqlite
      .prepare(
        `INSERT INTO items (id, feed_id, url, title, fetched_at, sent_at)
         VALUES ('ei1', 'e1', 'https://extra.example.com/1', 'Leisure Essay', ?, NULL)`,
      )
      .run(slotSec - 60);

    const run1 = await runScheduledTick(env, { nowSec: slotSec, mailer });
    expect(run1.digestsSent).toHaveLength(2);
    expect(mailer.sent).toHaveLength(2);

    expect(mailer.sent[0]!.subject).toBe("[feedpost · 6h] 1 new item — Main Feed");
    expect(mailer.sent[0]!.listId).toBe("<bucket-6h.feedpost.local>");
    expect(mailer.sent[0]!.text).toContain("Important Post");
    expect(mailer.sent[0]!.text).not.toContain("Leisure Essay");

    expect(mailer.sent[1]!.subject).toBe("[feedpost · extra · 6h] 1 new item — Extra Feed");
    expect(mailer.sent[1]!.listId).toBe("<extra-6h.feedpost.local>");
    expect(mailer.sent[1]!.text).toContain("Leisure Essay");
    expect(mailer.sent[1]!.text).not.toContain("Important Post");

    // Re-running the same slot produces 0 duplicate emails for either group
    const run2 = await runScheduledTick(env, { nowSec: slotSec, mailer });
    expect(run2.digestsSent).toHaveLength(0);
    expect(mailer.sent).toHaveLength(2);
  });

  it("sends paginated [1/3], [2/3], [3/3] emails in the same slot when items exceed MAX_ITEMS_PER_DIGEST", async () => {
    const slotSec = istToUnix("2026-12-28T14:00:00");
    fakeDb.sqlite
      .prepare(
        `INSERT INTO feeds (id, url, title, category, cadence_hours, digest_group, enabled, seeded_at, next_poll_at, consecutive_errors, last_error)
         VALUES ('big', 'https://big.example.com/rss', 'Big Extra Feed', 'Longform', 6, 'extra', 1, ?, ?, 5, 'HTTP 502')`,
      )
      .run(slotSec - 3600, slotSec + 9999);

    const ins = fakeDb.sqlite.prepare(
      `INSERT INTO items (id, feed_id, url, title, fetched_at, sent_at)
       VALUES (?, 'big', ?, ?, ?, NULL)`,
    );
    for (let i = 0; i < 95; i++) {
      ins.run(`p-${i}`, `https://big.example.com/${i}`, `Item ${i}`, slotSec - 1000 + i);
    }

    const res = await runScheduledTick(env, { nowSec: slotSec, mailer });
    expect(res.digestsSent).toHaveLength(3);
    expect(res.digestsSent.map((d) => d.itemCount)).toEqual([40, 40, 15]);
    expect(mailer.sent).toHaveLength(3);

    expect(mailer.sent[0]!.subject).toContain("[feedpost · extra · 6h] [1/3] 40 new items");
    expect(mailer.sent[1]!.subject).toContain("[feedpost · extra · 6h] [2/3] 40 new items");
    expect(mailer.sent[2]!.subject).toContain("[feedpost · extra · 6h] [3/3] 15 new items");

    // Feed error section appears only on part [1/3]
    expect(mailer.sent[0]!.text).toContain("Feed Errors");
    expect(mailer.sent[1]!.text).not.toContain("Feed Errors");
    expect(mailer.sent[2]!.text).not.toContain("Feed Errors");

    // All 95 items marked sent (zero growing backlog)
    const unsentRow = fakeDb.sqlite.prepare(`SELECT COUNT(*) AS cnt FROM items WHERE sent_at IS NULL`).get() as {
      cnt: number;
    };
    expect(unsentRow.cnt).toBe(0);

    // Re-running same slot sends 0 duplicates
    const dup = await runScheduledTick(env, { nowSec: slotSec, mailer });
    expect(dup.digestsSent).toHaveLength(0);
    expect(mailer.sent).toHaveLength(3);
  });
});
