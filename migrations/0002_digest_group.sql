-- Add per-feed digest_group support so separate email digests (e.g. 'main' vs 'extra')
-- can share the same cadence bucket (e.g. 6h at 08:00/14:00/20:00 IST).

ALTER TABLE feeds ADD COLUMN digest_group TEXT NOT NULL DEFAULT 'main';

PRAGMA defer_foreign_keys = true;

CREATE TABLE digests_new (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  cadence_hours       INTEGER NOT NULL CHECK (cadence_hours IN (4, 6, 8, 12)),
  digest_group        TEXT NOT NULL DEFAULT 'main',
  slot_key            TEXT NOT NULL,
  item_count          INTEGER NOT NULL,
  subject             TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed')),
  error               TEXT,
  created_at          INTEGER NOT NULL,
  sent_at             INTEGER,
  UNIQUE(cadence_hours, digest_group, slot_key)
);

INSERT INTO digests_new (id, cadence_hours, digest_group, slot_key, item_count, subject, status, error, created_at, sent_at)
SELECT id, cadence_hours, 'main', slot_key, item_count, subject, status, error, created_at, sent_at
FROM digests;

DROP TABLE digests;
ALTER TABLE digests_new RENAME TO digests;

CREATE INDEX IF NOT EXISTS idx_feeds_group_cadence ON feeds(enabled, cadence_hours, digest_group);
