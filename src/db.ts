import type {
  CadenceHours,
  FeedErrorRow,
  FeedRow,
  UnsentItemRow,
} from "./types.js";

const NINETY_DAYS_SECONDS = 90 * 24 * 3600;
const ONE_EIGHTY_DAYS_SECONDS = 180 * 24 * 3600;

export async function getDueFeeds(
  db: D1Database,
  nowSec: number,
  limit: number,
): Promise<FeedRow[]> {
  const result = await db
    .prepare(
      `SELECT id, url, title, category, cadence_hours, digest_group, enabled, etag, last_modified,
              seeded_at, last_polled_at, next_poll_at, consecutive_errors, last_error,
              error_notified_at
       FROM feeds
       WHERE enabled = 1 AND next_poll_at <= ?
       ORDER BY next_poll_at ASC
       LIMIT ?`,
    )
    .bind(nowSec, limit)
    .all<FeedRow>();
  return result.results ?? [];
}

export interface ItemInsertRecord {
  id: string;
  feedId: string;
  guid: string | null;
  url: string;
  title: string;
  author: string | null;
  summary: string | null;
  publishedAt: number | null;
  fetchedAt: number;
  sentAt: number | null;
}

export function buildFeedSuccessStatements(
  db: D1Database,
  feedId: string,
  params: {
    nowSec: number;
    nextPollAt: number;
    etag: string | null;
    lastModified: string | null;
    seededAt: number;
    items: ItemInsertRecord[];
  },
): D1PreparedStatement[] {
  const stmts: D1PreparedStatement[] = [];
  for (const item of params.items) {
    stmts.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO items
           (id, feed_id, guid, url, title, author, summary, published_at, fetched_at, sent_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          item.id,
          item.feedId,
          item.guid,
          item.url,
          item.title,
          item.author,
          item.summary,
          item.publishedAt,
          item.fetchedAt,
          item.sentAt,
        ),
    );
  }
  stmts.push(
    db
      .prepare(
        `UPDATE feeds
         SET etag = ?,
             last_modified = ?,
             seeded_at = COALESCE(seeded_at, ?),
             last_polled_at = ?,
             next_poll_at = ?,
             consecutive_errors = 0,
             last_error = NULL,
             error_notified_at = NULL
         WHERE id = ?`,
      )
      .bind(
        params.etag,
        params.lastModified,
        params.seededAt,
        params.nowSec,
        params.nextPollAt,
        feedId,
      ),
  );
  return stmts;
}

export function buildFeedNotModifiedStatement(
  db: D1Database,
  feedId: string,
  params: {
    nowSec: number;
    nextPollAt: number;
    etag: string | null;
    lastModified: string | null;
  },
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE feeds
       SET etag = ?,
           last_modified = ?,
           last_polled_at = ?,
           next_poll_at = ?,
           consecutive_errors = 0,
           last_error = NULL,
           error_notified_at = NULL
       WHERE id = ?`,
    )
    .bind(params.etag, params.lastModified, params.nowSec, params.nextPollAt, feedId);
}

export function buildFeedErrorStatement(
  db: D1Database,
  feedId: string,
  params: {
    nowSec: number;
    nextPollAt: number;
    consecutiveErrors: number;
    error: string;
  },
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE feeds
       SET last_polled_at = ?,
           next_poll_at = ?,
           consecutive_errors = ?,
           last_error = ?
       WHERE id = ?`,
    )
    .bind(params.nowSec, params.nextPollAt, params.consecutiveErrors, params.error, feedId);
}

export function buildFeedGoneStatement(
  db: D1Database,
  feedId: string,
  params: {
    nowSec: number;
    error: string;
  },
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE feeds
       SET enabled = 0,
           last_polled_at = ?,
           last_error = ?
       WHERE id = ?`,
    )
    .bind(params.nowSec, params.error, feedId);
}

export async function getActiveDigestGroupsForBucket(
  db: D1Database,
  cadenceHours: CadenceHours,
): Promise<string[]> {
  const result = await db
    .prepare(
      `SELECT DISTINCT digest_group FROM (
         SELECT f.digest_group
         FROM items i
         INNER JOIN feeds f ON f.id = i.feed_id
         WHERE i.sent_at IS NULL AND f.cadence_hours = ?
         UNION
         SELECT f.digest_group
         FROM feeds f
         WHERE f.enabled = 1
           AND f.cadence_hours = ?
           AND f.consecutive_errors >= 5
           AND f.error_notified_at IS NULL
       )
       ORDER BY CASE WHEN digest_group = 'main' THEN 0 ELSE 1 END, digest_group ASC`,
    )
    .bind(cadenceHours, cadenceHours)
    .all<{ digest_group: string }>();
  return (result.results ?? []).map((r) => r.digest_group || "main");
}

export async function getUnsentItemsForBucket(
  db: D1Database,
  cadenceHours: CadenceHours,
  maxItems: number,
  digestGroup = "main",
): Promise<{ items: UnsentItemRow[]; overflowCount: number }> {
  const countRow = await db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM items i
       INNER JOIN feeds f ON f.id = i.feed_id
       WHERE i.sent_at IS NULL AND f.cadence_hours = ? AND f.digest_group = ?`,
    )
    .bind(cadenceHours, digestGroup)
    .first<{ cnt: number }>();

  const totalCount = countRow?.cnt ?? 0;
  if (totalCount === 0) {
    return { items: [], overflowCount: 0 };
  }

  const rows = await db
    .prepare(
      `SELECT i.id, i.feed_id, f.title AS feed_title, f.category AS feed_category,
              i.url, i.title, i.author, i.summary, i.published_at, i.fetched_at
       FROM items i
       INNER JOIN feeds f ON f.id = i.feed_id
       WHERE i.sent_at IS NULL AND f.cadence_hours = ? AND f.digest_group = ?
       ORDER BY COALESCE(i.published_at, i.fetched_at) ASC, i.fetched_at ASC
       LIMIT ?`,
    )
    .bind(cadenceHours, digestGroup, maxItems)
    .all<UnsentItemRow>();

  const items = rows.results ?? [];
  const overflowCount = Math.max(0, totalCount - items.length);
  return { items, overflowCount };
}

export async function getNewFeedErrorsForBucket(
  db: D1Database,
  cadenceHours: CadenceHours,
  digestGroup = "main",
): Promise<FeedErrorRow[]> {
  const result = await db
    .prepare(
      `SELECT id, title, url, consecutive_errors, last_error
       FROM feeds
       WHERE enabled = 1
         AND cadence_hours = ?
         AND digest_group = ?
         AND consecutive_errors >= 5
         AND error_notified_at IS NULL
       ORDER BY title ASC`,
    )
    .bind(cadenceHours, digestGroup)
    .all<FeedErrorRow>();
  return result.results ?? [];
}

export async function claimDigestSlot(
  db: D1Database,
  params: {
    cadenceHours: CadenceHours;
    digestGroup?: string;
    slotKey: string;
    itemCount: number;
    subject: string;
    nowSec: number;
  },
): Promise<{ digestId: number } | null> {
  const digestGroup = params.digestGroup?.trim() || "main";
  const existing = await db
    .prepare(
      `SELECT id, status FROM digests WHERE cadence_hours = ? AND digest_group = ? AND slot_key = ?`,
    )
    .bind(params.cadenceHours, digestGroup, params.slotKey)
    .first<{ id: number; status: string }>();

  if (existing) {
    if (existing.status === "sent" || existing.status === "pending") {
      return null;
    }
    // Retry a previously failed slot atomically
    const updated = await db
      .prepare(
        `UPDATE digests
         SET status = 'pending',
             error = NULL,
             item_count = ?,
             subject = ?,
             created_at = ?
         WHERE id = ? AND status = 'failed'`,
      )
      .bind(params.itemCount, params.subject, params.nowSec, existing.id)
      .run();
    if ((updated.meta?.changes ?? 0) === 0) return null;
    return { digestId: existing.id };
  }

  const inserted = await db
    .prepare(
      `INSERT OR IGNORE INTO digests
       (cadence_hours, digest_group, slot_key, item_count, subject, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
    )
    .bind(params.cadenceHours, digestGroup, params.slotKey, params.itemCount, params.subject, params.nowSec)
    .run();

  if ((inserted.meta?.changes ?? 0) === 0) {
    return null;
  }

  const row = await db
    .prepare(`SELECT id FROM digests WHERE cadence_hours = ? AND digest_group = ? AND slot_key = ?`)
    .bind(params.cadenceHours, digestGroup, params.slotKey)
    .first<{ id: number }>();

  return row ? { digestId: row.id } : null;
}

export async function markDigestSent(
  db: D1Database,
  digestId: number,
  itemIds: string[],
  errorFeedIds: string[],
  nowSec: number,
): Promise<void> {
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE digests SET status = 'sent', sent_at = ?, error = NULL WHERE id = ?`,
      )
      .bind(nowSec, digestId),
  ];

  for (const itemId of itemIds) {
    stmts.push(
      db
        .prepare(`UPDATE items SET sent_at = ?, digest_id = ? WHERE id = ?`)
        .bind(nowSec, digestId, itemId),
    );
  }

  for (const feedId of errorFeedIds) {
    stmts.push(
      db
        .prepare(`UPDATE feeds SET error_notified_at = ? WHERE id = ?`)
        .bind(nowSec, feedId),
    );
  }

  await db.batch(stmts);
}

export async function markDigestFailed(
  db: D1Database,
  digestId: number,
  error: string,
): Promise<void> {
  await db
    .prepare(`UPDATE digests SET status = 'failed', error = ? WHERE id = ?`)
    .bind(error, digestId)
    .run();
}

export async function runRetentionCleanup(db: D1Database, nowSec: number): Promise<void> {
  const itemCutoff = nowSec - NINETY_DAYS_SECONDS;
  const digestCutoff = nowSec - ONE_EIGHTY_DAYS_SECONDS;
  await db.batch([
    db
      .prepare(`DELETE FROM items WHERE sent_at IS NOT NULL AND fetched_at < ?`)
      .bind(itemCutoff),
    db.prepare(`DELETE FROM digests WHERE created_at < ?`).bind(digestCutoff),
  ]);
}

export async function recordLastRunAt(db: D1Database, nowSec: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO meta (key, value) VALUES ('last_run_at', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .bind(new Date(nowSec * 1000).toISOString())
    .run();
}

export async function getLastRunAt(db: D1Database): Promise<string | null> {
  const row = await db
    .prepare(`SELECT value FROM meta WHERE key = 'last_run_at'`)
    .first<{ value: string }>();
  return row?.value ?? null;
}
