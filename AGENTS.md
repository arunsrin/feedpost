# AGENTS.md — `feedpost` Conventions & Gotchas

`feedpost` is a zero-UI RSS/Atom/JSON Feed → batched email digest Worker running on Cloudflare Workers Free tier (`*/15 * * * *` cron, D1 SQLite, `send_email` binding).

## Key Commands (Windows PowerShell)
```powershell
npm run typecheck         # tsc --noEmit
npm test                  # vitest run (6 suites, 40 tests; uses node:sqlite FakeD1Database)
npm run stats             # remote D1 stats by group/category (also --days N, --local)
npm run sync              # sync feeds.json -> remote D1 (pass -- --local or -- --dry-run)
npm run db:migrate:remote # apply migrations/*.sql to remote D1
npm run deploy            # deploy Worker (only needed when src/ or wrangler.jsonc changes)
```

## Architecture & Important Gotchas
1. **No `nodejs_compat` needed:** `src/digest.ts` imports `mimetext/browser` (uses `\r\n`, zero `node:os`/`Buffer` imports) and encodes both parts with RFC 2045 UTF-8 `quoted-printable` (lines ≤ 76 octets). Keep `wrangler.jsonc` free of `nodejs_compat` unless genuinely required.
2. **Wrangler v4 binary path:** Do **not** use `createRequire().resolve("wrangler/bin/wrangler.js")` (fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`). Scripts invoke `path.resolve(process.cwd(), "node_modules/wrangler/bin/wrangler.js")` via `spawnSync(process.execPath, ..., { shell: false })`.
3. **D1 migrations & foreign keys:** Never `DROP TABLE digests` in a D1 migration while `items.digest_id` references `digests(id)` — D1 rolls back with `SQLITE_CONSTRAINT_FOREIGNKEY`. Use additive `ALTER TABLE ADD COLUMN` migrations (see `migrations/0002_digest_group.sql`, which prefixes non-`main` `slot_key`s with `<digest_group>:`).
4. **Oversized feeds (`> 512 KiB`):** `src/fetcher.ts` streams up to `MAX_BODY_BYTES` and sets `truncated: true`; `src/parser.ts` parses complete `<item>`/`<entry>` elements from the prefix (cap `50` items/feed) and fails closed if 0 usable items fit or if the feed is truncated JSON.
5. **Dynamic `<lastBuildDate>`:** Many feeds (e.g. `aifeed.dev`, Ghost blogs like `thegradient.pub`) stamp `<lastBuildDate>` with `now()` on every fetch even with zero new posts. Always judge feed freshness by item `published_at`, not `<lastBuildDate>` or `last_polled_at`.
6. **Workflow & repo hygiene:** Always work on a branch → PR → merge to `main`. Keep OPML exports (`import.xml`, `Inoreader-*.xml`) untracked. Changing only `feeds.json` only requires `npm run sync` (no Worker redeploy). Run `npm run typecheck && npm test` before merging code changes.
7. **Security:** Store `SENDER_ADDRESS`, `RECIPIENT_ADDRESS`, and optional `ADMIN_TOKEN` strictly in Cloudflare Worker secrets. Keep `GET /health` free of PII/counts/URLs, and keep `POST /admin/run` disabled (`404`) when `ADMIN_TOKEN` is unset. Prefer CLI scripts (`npm run stats`) over adding public HTTP endpoints.
