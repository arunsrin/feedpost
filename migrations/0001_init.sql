-- feedpost initial D1 schema

CREATE TABLE IF NOT EXISTS feeds (
  id                  TEXT PRIMARY KEY,
  url                 TEXT NOT NULL UNIQUE,
  title               TEXT NOT NULL,
  category            TEXT,
  cadence_hours       INTEGER NOT NULL DEFAULT 12 CHECK (cadence_hours IN (4, 6, 8, 12)),
  enabled             INTEGER NOT NULL DEFAULT 1,
  etag                TEXT,
  last_modified       TEXT,
  seeded_at           INTEGER,          -- NULL until first successful fetch completes
  last_polled_at      INTEGER,
  next_poll_at        INTEGER NOT NULL DEFAULT 0,
  consecutive_errors  INTEGER NOT NULL DEFAULT 0,
  last_error          TEXT,
  error_notified_at   INTEGER           -- Set once consecutive_errors >= 5 has been reported in a digest
);

CREATE TABLE IF NOT EXISTS digests (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  cadence_hours       INTEGER NOT NULL CHECK (cadence_hours IN (4, 6, 8, 12)),
  slot_key            TEXT NOT NULL,    -- e.g. '6h:2026-12-27T14:00+05:30'
  item_count          INTEGER NOT NULL,
  subject             TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed')),
  error               TEXT,
  created_at          INTEGER NOT NULL,
  sent_at             INTEGER,
  UNIQUE(cadence_hours, slot_key)
);

CREATE TABLE IF NOT EXISTS items (
  id                  TEXT PRIMARY KEY, -- SHA-256 of (feed_id + ':' + stable_key)
  feed_id             TEXT NOT NULL REFERENCES feeds(id),
  guid                TEXT,
  url                 TEXT NOT NULL,
  title               TEXT NOT NULL,
  author              TEXT,
  summary             TEXT,             -- Plain text, truncated to maxSummaryChars
  published_at        INTEGER,          -- Unix seconds (from feed, nullable)
  fetched_at          INTEGER NOT NULL, -- Unix seconds
  digest_id           INTEGER REFERENCES digests(id) ON DELETE SET NULL,
  sent_at             INTEGER           -- NULL = queued; non-NULL = sent or baseline-seeded
);

CREATE INDEX IF NOT EXISTS idx_items_unsent ON items(feed_id, sent_at) WHERE sent_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_items_fetched ON items(fetched_at);
CREATE INDEX IF NOT EXISTS idx_feeds_next_poll ON feeds(enabled, next_poll_at);

CREATE TABLE IF NOT EXISTS meta (
  key                 TEXT PRIMARY KEY,
  value               TEXT NOT NULL
);
