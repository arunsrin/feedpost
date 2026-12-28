-- Add per-feed digest_group support without rebuilding the digests table
-- (avoids D1 foreign-key constraint errors on DROP TABLE digests referenced by items).
-- For non-'main' groups, slot_key is prefixed with '<digest_group>:' so the original
-- UNIQUE(cadence_hours, slot_key) constraint stays satisfied with zero downtime.

ALTER TABLE feeds ADD COLUMN digest_group TEXT NOT NULL DEFAULT 'main';
ALTER TABLE digests ADD COLUMN digest_group TEXT NOT NULL DEFAULT 'main';

CREATE UNIQUE INDEX IF NOT EXISTS idx_digests_group_slot ON digests(cadence_hours, digest_group, slot_key);
CREATE INDEX IF NOT EXISTS idx_feeds_group_cadence ON feeds(enabled, cadence_hours, digest_group);
