# `feedpost` — Personal Feed-to-Email Digest Specification

> A private, zero-UI, personal RSS/Atom/JSON Feed → batched email digest service built for **~100 feeds**, **per-feed `4 / 6 / 8 / 12` hour digest buckets**, **OPML import**, and **$0/month execution on the Cloudflare Workers Free tier**.

*(Suggested repo/tool name: **`feedpost`**. Alternatives: `trottr`, `feedmail`, `digestd`.)*

---

## 1. Confirmed Scope & Decisions

| Decision | Locked Choice |
| :--- | :--- |
| **Repo & Visibility** | Dedicated **private** repository (separate from Tools Hub, which is static-only) |
| **Scale** | **~100 feeds** |
| **Recipient** | Personal **Gmail** address (verified as a Cloudflare Destination Address) |
| **Sender** | **Cloudflare Email Service** (`send_email` binding) on a dedicated sending subdomain (free & simplest — zero third-party keys) |
| **Digest Cadence** | **Per-feed buckets**: `4`, `6`, `8`, or `12` hours |
| **Subscription Workflow** | Git-tracked `feeds.json` + CLI sync script + **OPML import** (zero UI) |
| **Quiet Hours** | Configurable via env vars (e.g. skip `00:00–06:00` IST so overnight items roll into morning) |

### Goals
- Poll ~100 feeds reliably within Cloudflare Free-tier limits (10 ms CPU, 50 external subrequests, 50 D1 queries per invocation).
- Send clean batched digests per cadence bucket (`4h`, `6h`, `8h`, `12h`) to your verified Gmail address.
- First-class **OPML import** that preserves existing per-feed cadence overrides and handles nested folder categories.
- Zero backfill spam on newly added feeds, zero duplicate emails on retries, and zero empty-digest noise.

### Non-Goals (MVP)
- Multi-user support or sending to arbitrary/unverified recipients.
- Real-time / instant push notifications or WebSub.
- Full-text article scraping beyond feed content.
- Web UI dashboard.

---

## 2. Cloudflare Free-Tier Stack & 100-Feed Capacity Math

### Why `*/15 * * * *` (Single Cron Trigger)?
With **~100 feeds** and a **4h minimum cadence**, polling 15+ feeds on an hourly cron risks hitting both the **10 ms CPU ceiling** and the **50 external subrequests limit** (redirects count as subrequests).

Running a **single** Cron Trigger every 15 minutes (`*/15 * * * *`) with a cap of **10 feeds/tick** solves both:

| Metric | Free-Tier Limit | `feedpost` Usage (~100 feeds) |
| :--- | :--- | :--- |
| **Cron Triggers** | 5 per account (shared) | **1 slot** (`*/15 * * * *`) |
| **Scheduled Invocations** | 100,000/day | **96/day** (0.096%) |
| **Feed Throughput** | — | **40 feeds/hr** → **160 feeds/4h**, **240/6h**, **480/12h** (comfortable headroom even if all 100 feeds are `4h`!) |
| **External Subrequests** | **50/invocation** (incl. redirects) | Max 10 feeds × (1 req + up to 3 redirects) = **≤ 40 subrequests** (budget-tracked at runtime) |
| **CPU Time** | **10 ms/invocation** (strict) | Max 10 feeds/tick, conditional `GET` (`304` ≈ 0 CPU), `512 KiB` body cap, lightweight streaming/regex XML parser |
| **D1 Row Writes** | 100,000/day | ~300–600 feed updates + ~100–500 items ≈ **< 1,500/day** (1.5%) |
| **D1 Queries** | **50/invocation** | Always batch with `env.DB.batch()` (typically **< 10 queries/tick**) |
| **D1 Storage** | 5 GB (500 MB/db) | ~1–5 MB with 90-day item pruning |
| **Email Sending (`send_email`)** | **$0, no monthly quota** *(verified destinations only)* | 100% free to your verified Gmail address |

> **Subdomain Warning:** If your apex domain (e.g. `arunsr.in`) already has incoming email / MX records, onboard a **dedicated sending subdomain** (e.g. `digest.arunsr.in` or `mail.arunsr.in`) under **Compute & AI → Email Service → Email Sending** so apex mail routing is untouched. Cloudflare auto-manages SPF/DKIM records on that subdomain.

> **Fallback escape hatch:** Keep sending behind a tiny `Mailer` interface (`sendDigest(msg)`) so swapping in Resend or upgrading to Workers Paid is a one-file change if ever needed.

---

## 3. Architecture

```mermaid
flowchart LR
    OPML["export.opml"] -->|"npm run import-opml"| Config["feeds.json\n(git-tracked, private repo)"]
    Config -->|"npm run sync"| D1[("D1 SQLite\nfeeds / items / digests")]

    Cron["Single Cron Trigger\n*/15 * * * * (UTC)"] --> Handler["scheduled() handler"]
    Handler --> Poll["1. Poll up to 10 due feeds\n(ETag / If-Modified-Since,\nsubrequest budget guard)"]
    Poll --> Parse["Parse RSS 2.0 / Atom / JSON Feed\n+ Sanitize + Truncate"]
    Parse --> D1

    Handler --> Check{"IST top of hour?\n(localMinute === 0)"}
    Check -->|Yes| Due["2. Find due cadence buckets\n(4h / 6h / 8h / 12h)\noutside quiet hours"]
    Due --> Mime["Build multipart/alternative\nMIME (plain + HTML)\nvia mimetext"]
    Mime --> Mail["Cloudflare Email Service\nenv.SEND_EMAIL.send()"]
    Mail --> Mark["Mark items sent_at\n+ update digest row"]
    Mark --> D1
```

**Timezone Alignment Note:** `IST` is `UTC+5:30`, so `*/15 * * * *` fires at `:00`, `:15`, `:30`, and `:45` UTC — meaning **`:30` UTC hits the exact top of every IST hour (`localMinute === 0`)**.
- Feed polling runs on **every** 15-minute tick.
- Digest dispatch checks run **only** when `localMinute === 0` (every IST whole hour).
- Daily retention pruning runs once per day (e.g. `localHour === 3 && localMinute === 0`).

---

## 4. Repository Layout

```text
feedpost/
├── wrangler.jsonc              # Worker entry, cron trigger, D1 + send_email bindings
├── package.json                # Minimal deps: mimetext (runtime), wrangler/vitest/ts (dev)
├── tsconfig.json
├── feeds.json                  # Source-of-truth subscriptions (private repo)
├── migrations/
│   └── 0001_init.sql           # D1 schema
├── scripts/
│   ├── import-opml.ts          # Parse OPML -> merge into feeds.json
│   └── sync-feeds.ts           # Diff/sync feeds.json -> D1 SQL (via wrangler d1 execute)
├── src/
│   ├── index.ts                # Worker fetch() (/health, optional /admin/run) + scheduled()
│   ├── types.ts                # Env bindings, config & domain types
│   ├── scheduler.ts            # Per-feed bucket math (4/6/8/12h), timezone, quiet hours
│   ├── fetcher.ts              # Conditional GET, manual redirect budgeting, timeout, backoff
│   ├── parser.ts               # Lightweight RSS 2.0, Atom 1.0, JSON Feed 1.1 parser
│   ├── sanitize.ts             # HTML stripping/escaping, URL validation, summary truncation
│   ├── digest.ts               # Grouping by feed, plain-text + HTML MIME rendering
│   ├── mailer.ts               # Mailer interface + Cloudflare send_email adapter
│   └── db.ts                   # Batched D1 queries & retention cleanup
├── test/
│   ├── fixtures/               # RSS 2.0, Atom 1.0, JSON Feed 1.1, OPML, malformed XML
│   ├── opml.test.ts
│   ├── parser.test.ts
│   ├── scheduler.test.ts
│   ├── fetcher.test.ts
│   ├── digest.test.ts
│   └── worker.test.ts          # End-to-end scheduled() tests with mocked D1, fetch, SEND_EMAIL
├── SPEC.md                     # This file
└── README.md
```

### Dependencies
- **Runtime:** `mimetext` (lightweight, Workers-native MIME builder). No heavy XML/HTML DOM libraries (`cheerio`, `jsdom`, `rss-parser`).
- **Dev:** `typescript`, `wrangler`, `vitest`, `@cloudflare/workers-types` (plus optional `tsx` for running `scripts/*.ts` cleanly).

---

## 5. Subscription Management & OPML Import

### `feeds.json` Schema
```json
{
  "timezone": "Asia/Kolkata",
  "defaultCadenceHours": 12,
  "quietHours": { "start": 0, "end": 6 },
  "maxItemsPerDigest": 40,
  "maxSummaryChars": 320,
  "feeds": [
    {
      "id": "simonwillison",
      "url": "https://simonwillison.net/atom/everything/",
      "title": "Simon Willison",
      "cadenceHours": 6,
      "category": "tech",
      "enabled": true
    },
    {
      "id": "hn-best",
      "url": "https://hnrss.org/best",
      "title": "Hacker News Best",
      "cadenceHours": 12,
      "category": "news",
      "enabled": true
    }
  ]
}
```
- **Allowed `cadenceHours`:** `4 | 6 | 8 | 12` (validated during import and sync).

### `npm run import-opml -- <path-to-file.opml>`
Requirements for `scripts/import-opml.ts`:
- Parse standard OPML 1.0 / 2.0 `<outline>` elements (both flat lists and nested folder hierarchies).
- Map parent folder `text` / `title` to `category` (joining nested folders with `/`, e.g. `tech/ai`).
- Extract `xmlUrl` (skip outlines without `xmlUrl`), prefer `title` then `text` for feed title.
- Generate stable deterministic `id` slug from feed hostname/path (handling collisions cleanly).
- Decode XML entities (`&amp;`, `&quot;`, `&#39;`, etc.) and reject non-`http:` / `https:` URLs.
- **Deduplicate by normalized `xmlUrl`** against both the OPML itself and existing `feeds.json`.
- **Non-destructive merge:** When re-importing an updated OPML, preserve any existing feed's manually tuned `cadenceHours`, `title`, and `enabled` flag; only add new feeds (with `defaultCadenceHours`) and optionally report feeds present in `feeds.json` but absent from the OPML (without silently deleting them).
- Support `--dry-run` flag to preview added / skipped / duplicate counts before writing.

### `npm run sync`
- Reads and validates `feeds.json`.
- Generates idempotent SQL that:
  - Upserts every feed in `feeds.json` (`INSERT ... ON CONFLICT(url) DO UPDATE`) while preserving runtime state (`etag`, `last_modified`, `seeded_at`, `last_polled_at`, `next_poll_at`, `consecutive_errors`).
  - Staggers initial `next_poll_at` across newly added feeds (`now + hash(id) % 3600` seconds) so importing 100 feeds doesn't thundering-herd a single tick.
  - Marks feeds removed from `feeds.json` as `enabled = 0` (preserving seen-item history in case you re-add one later).
- Applies via `npx wrangler d1 execute feedpost-db --remote --file=.tmp-sync.sql` (plus `--local` flag for testing).

### Minimal HTTP Surface
- `GET /health` — unauthenticated generic heartbeat (`{ ok: true, lastRunAt }`; no feed URLs, counts, or email addresses).
- `POST /admin/run` *(optional, Bearer-protected via `env.ADMIN_TOKEN`)* — trigger a poll/digest pass manually (`?dryRun=1`, `?forceDigest=1`, `?bucket=6`). Disabled completely if `ADMIN_TOKEN` is unset.

---

## 6. D1 Data Model (`migrations/0001_init.sql`)

```sql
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
  last_error          TEXT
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
  digest_id           INTEGER REFERENCES digests(id),
  sent_at             INTEGER           -- NULL = queued; non-NULL = sent or baseline-seeded
);

CREATE INDEX IF NOT EXISTS idx_items_unsent ON items(feed_id, sent_at) WHERE sent_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_items_fetched ON items(fetched_at);
CREATE INDEX IF NOT EXISTS idx_feeds_next_poll ON feeds(enabled, next_poll_at);

CREATE TABLE IF NOT EXISTS digests (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  cadence_hours       INTEGER NOT NULL CHECK (cadence_hours IN (4, 6, 8, 12)),
  slot_key            TEXT NOT NULL,    -- e.g. '6h:2026-12-27T12:00+05:30'
  item_count          INTEGER NOT NULL,
  subject             TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed')),
  error               TEXT,
  created_at          INTEGER NOT NULL,
  sent_at             INTEGER,
  UNIQUE(cadence_hours, slot_key)
);

CREATE TABLE IF NOT EXISTS meta (
  key                 TEXT PRIMARY KEY,
  value               TEXT NOT NULL
);
```

### Retention Policy (daily cleanup)
- Delete `items` where `sent_at IS NOT NULL` and `fetched_at < now - 90 days`.
- Delete `digests` where `created_at < now - 180 days`.
- Record `meta['last_run_at']` after each scheduled run for `/health`.

---

## 7. Feed Polling, Parsing & Deduplication

1. **First-Poll Seeding (Critical for 100-feed OPML Import!):**
   - When `seeded_at IS NULL` on a feed's first successful fetch, insert all current items with `sent_at = fetched_at` (baseline-seen, **not emailed**) and set `seeded_at = now`.
   - Importing 100 feeds will send **0 backfill emails**. Only posts published *after* seeding appear in digests.
2. **Polling Schedule per Feed:**
   - On success, schedule `next_poll_at = now + pollIntervalSeconds`, where `pollIntervalSeconds` is slightly faster than the feed's bucket so fresh items land before the digest window:
     - `4h` bucket → poll every **3h**
     - `6h` bucket → poll every **4h**
     - `8h` bucket → poll every **6h**
     - `12h` bucket → poll every **6h**
   - Always query `WHERE enabled = 1 AND next_poll_at <= ? ORDER BY next_poll_at ASC LIMIT 10`.
3. **Subrequest Budget & Redirect Handling:**
   - Track `remainingSubrequests` starting at `40` (safety buffer below Cloudflare's `50` hard limit).
   - Fetch with `redirect: 'manual'`, following up to **3 redirects** manually while decrementing `remainingSubrequests` on each hop. Stop fetching additional feeds if `remainingSubrequests < 4`.
   - Enforce `AbortSignal.timeout(8000)` and read at most **`512 KiB`** of response body (bail gracefully if exceeded and record `last_error = 'Feed exceeds 512 KiB limit'`).
   - Send `If-None-Match` / `If-Modified-Since` and a clear `User-Agent: feedpost/1.0`. On `304 Not Modified`, update timestamps and reset errors without parsing.
4. **Supported Feed Formats:**
   - **RSS 2.0** (`<rss><channel><item>`) — `guid`, `link`, `title`, `description`, `content:encoded`, `pubDate`, `dc:creator`/`author`.
   - **Atom 1.0** (`<feed><entry>`) — `id`, `<link rel="alternate" href="...">`, `title`, `summary`, `content`, `published`/`updated`, `author/name`.
   - **JSON Feed 1.1** — `items[].id`, `url`, `title`, `summary`/`content_text`/`content_html`, `date_published`, `authors`.
   - Unwrap `<![CDATA[...]]>`, decode named & numeric XML entities, resolve relative URLs against feed URL, reject non-`http:`/`https:` schemes.
5. **Deduplication:**
   - Stable key priority: `guid`/`id` → canonicalized `url` (strip `utm_*`, `fbclid`, fragment) → `title + published_at`.
   - `items.id = SHA-256(feed_id + ':' + stable_key)`.
   - Insert with `INSERT OR IGNORE` via a single `env.DB.batch()`.
6. **Error Backoff:**
   - On network/timeout/HTTP/parse error: increment `consecutive_errors`, save truncated `last_error`, back off `min(48h, 1h * 2^(errors - 1))` (respecting `Retry-After` header when valid).
   - On `410 Gone`: set `enabled = 0` and record error.
   - When a feed hits `consecutive_errors === 5`, include a compact "Feed Errors" section at the bottom of the next outgoing digest (no separate spammy alert email).

---

## 8. Per-Feed Digest Buckets & Email Format

1. **Bucket Triggering (`4`, `6`, `8`, `12` hours):**
   - Only check buckets when `localMinute === 0` in `DIGEST_TIMEZONE` (`Asia/Kolkata`).
   - Respect quiet hours (`QUIET_HOURS_START` to `QUIET_HOURS_END`, e.g. `0` to `6` → suppress sending at 00:00–05:59 IST; queued items automatically roll into the next active slot for that bucket).
   - A bucket `C` is due when `localHour % C === 0` (at IST whole hours):
     - **`4h`**: `08:00`, `12:00`, `16:00`, `20:00` *(00:00, 04:00 suppressed if quiet hours 0–6)*
     - **`6h`**: `06:00`, `12:00`, `18:00` *(00:00 suppressed)*
     - **`8h`**: `08:00`, `16:00` *(00:00 suppressed)*
     - **`12h`**: `12:00` *(00:00 suppressed — or set `QUIET_HOURS_END=0` / shift offset if you prefer morning `08:00` & evening `20:00`!)*
   - > **Tip on `12h` timing:** With default modulo, `12h` fires at `00:00` & `12:00` IST. Adding an optional `DIGEST_OFFSET_HOURS` (e.g. `8` → `12h` at `08:00`/`20:00`, `8h` at `08:00`/`16:00`, `6h` at `08:00`/`14:00`/`20:00`, `4h` at `08:00`/`12:00`/`16:00`/`20:00`) makes all four buckets align naturally to waking hours!
   - **Overlap behavior:** At hours where multiple buckets are due (e.g. `12:00` IST), each bucket sends its own clearly labeled digest (`[feedpost · 4h]`, `[feedpost · 6h]`, `[feedpost · 12h]`) so bucket idempotency and Gmail label filtering stay super clean.
2. **Idempotency & Empty Suppression:**
   - Insert `(cadence_hours, slot_key, status='pending')` in `digests` before sending.
   - Skip if a `sent` row already exists for `(cadence_hours, slot_key)`.
   - Skip sending entirely if `item_count === 0` and no feed newly hit `consecutive_errors === 5`.
3. **Email Layout (`multipart/alternative` via `mimetext`):**
   - **Subject:** `[feedpost · 6h] 7 new items across 3 feeds (27 Dec 2026)` (or `[feedpost · 6h] 1 new item — Simon Willison`).
   - **Grouping:** Grouped by category (optional) then feed title.
   - **Item line:** Clickable title link, optional author + local timestamp, truncated plain-text summary (HTML-escaped).
   - **Overflow cap:** Cap at `MAX_ITEMS_PER_DIGEST` (default `40`); leave overflow items with `sent_at IS NULL` and add footer note `"+ N more items queued for the next digest"`.
   - **Zero tracking:** No external CSS, fonts, images, or pixels. Clean inline styles, `max-width: 640px`, readable in both Gmail light and dark modes, plus a neat plain-text fallback.
   - **Headers:** `Auto-Submitted: auto-generated`, `List-Id: <bucket-{C}h.feedpost.local>`, `Message-ID`, `Date`.
   - *(Bonus for Gmail)*: Because the subject and `List-Id` include the bucket (`4h` / `6h` / `8h` / `12h`), you can create simple Gmail filters/labels per bucket effortlessly.
4. **Retry Semantics:**
   - Mark `items.sent_at = now` and `digests.status = 'sent'` **only after** `env.SEND_EMAIL.send()` succeeds.
   - On send failure, set `digests.status = 'failed'` and leave `items.sent_at = NULL` so the next due slot retries delivery.

---

## 9. Security & Reliability

- Escape all feed-provided strings before inserting into HTML emails; strip `\r`/`\n` from email `Subject` and `From` display names.
- Allow only `http:` and `https:` URLs in feed definitions, redirects, and email links.
- Store `SENDER_ADDRESS`, `RECIPIENT_ADDRESS`, and optional `ADMIN_TOKEN` via `wrangler secret put` (never committed to git).
- `/health` never exposes feed URLs, counts, or email addresses.

---

## 10. `wrangler.jsonc` Reference

```jsonc
{
  "name": "feedpost",
  "main": "src/index.ts",
  "compatibility_date": "2026-01-01",
  "observability": {
    "enabled": true
  },
  "triggers": {
    "crons": ["*/15 * * * *"] // 96 ticks/day; polls <=10 feeds/tick; dispatches digests at IST :00
  },
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "feedpost-db",
      "database_id": "<REPLACE_WITH_CREATED_ID>"
    }
  ],
  "send_email": [
    {
      "name": "SEND_EMAIL"
    }
  ],
  "vars": {
    "DIGEST_TIMEZONE": "Asia/Kolkata",
    "DIGEST_OFFSET_HOURS": "8",
    "QUIET_HOURS_START": "0",
    "QUIET_HOURS_END": "6",
    "SENDER_NAME": "feedpost",
    "MAX_FEEDS_PER_TICK": "10",
    "MAX_BODY_BYTES": "524288",
    "MAX_ITEMS_PER_DIGEST": "40",
    "MAX_SUMMARY_CHARS": "320"
  }
}
```

---

## 11. Testing & Local Verification Plan

- **`test/opml.test.ts`:** Nested OPML categories, entity decoding, non-HTTP URL rejection, duplicate URLs, non-destructive re-import preserving `cadenceHours` & `enabled`, `--dry-run`.
- **`test/parser.test.ts`:** RSS 2.0, Atom 1.0, JSON Feed 1.1, CDATA, entities, malformed XML, missing `guid`, relative URL resolution, `javascript:` rejection, oversized body bailout.
- **`test/scheduler.test.ts`:** Per-feed `4/6/8/12h` bucket firing in `Asia/Kolkata` (+05:30), `DIGEST_OFFSET_HOURS`, quiet hours rollover, `localMinute === 0` gating, `slot_key` idempotency.
- **`test/fetcher.test.ts`:** `304 Not Modified`, manual redirect hops decrementing subrequest budget, stopping when budget < 4, timeout abort, exponential backoff, `410 Gone`.
- **`test/digest.test.ts`:** Grouping by category/feed, XSS escaping, CR/LF header stripping, empty-batch suppression, overflow cap leaving remainder queued, `List-Id` headers per bucket.
- **`test/worker.test.ts`:** End-to-end `scheduled()` with mocked D1, `fetch`, and `SEND_EMAIL` proving:
  1. Initial 100-feed seed sends **0** emails.
  2. Subsequent tick queues new items only into their owning feed's cadence bucket.
  3. Re-running the same slot produces **0** duplicate emails.
  4. `SEND_EMAIL` error leaves `sent_at IS NULL` for retry.
  5. `/health` leaks no PII; `/admin/run` rejects missing/bad token.
- **Local smoke test:** `npx wrangler dev --test-scheduled` → hit `/__scheduled?cron=*/15+*+*+*+*`.

---

## 12. One-Time Cloudflare Setup Checklist

1. Pick a **dedicated sending subdomain** on a Cloudflare-managed domain (e.g. `digest.arunsr.in`) so existing apex MX records stay untouched.
2. In Cloudflare Dashboard: **Compute & AI → Email Service → Email Sending** → onboard the sending subdomain (auto-configures SPF/DKIM).
3. Under **Email Routing → Destination Addresses** → add and verify your personal Gmail address.
4. Create D1 DB: `npx wrangler d1 create feedpost-db` and update `database_id` in `wrangler.jsonc`.
5. Run migration: `npx wrangler d1 migrations apply feedpost-db --remote`.
6. Set secrets:
   - `npx wrangler secret put SENDER_ADDRESS` (e.g. `digest@digest.arunsr.in`)
   - `npx wrangler secret put RECIPIENT_ADDRESS` (your Gmail address)
   - `npx wrangler secret put ADMIN_TOKEN` (optional, for manual `/admin/run`)
7. Import your OPML: `npm run import-opml -- path/to/subscriptions.opml` → adjust per-feed `cadenceHours` in `feeds.json`.
8. Sync & deploy: `npm run sync && npx wrangler deploy`.
9. Let the first ~10 ticks (or manual `/admin/run`) seed all ~100 feeds (confirm **0** backfill emails), then verify subsequent posts arrive in their bucket digests.

---

## 13. MVP Acceptance Criteria

- [ ] Deploys cleanly via `wrangler deploy` using only Free-tier bindings (1 Cron Trigger, D1, `send_email`).
- [ ] `import-opml` imports ~100 feeds cleanly with folder categories, deduplication, and non-destructive merge on re-import.
- [ ] First poll of every feed seeds existing items as baseline-seen and sends **0** backfill emails.
- [ ] Polling respects `MAX_FEEDS_PER_TICK = 10`, manual redirect budgeting (`≤ 40` subrequests), `512 KiB` body cap, conditional `GET`, and batched D1 writes.
- [ ] Each feed delivers only in its assigned `4h`, `6h`, `8h`, or `12h` bucket, aligned to `Asia/Kolkata` with `DIGEST_OFFSET_HOURS` and quiet hours.
- [ ] Valid `multipart/alternative` (plain text + HTML) digest sent via `send_email` only when unsent items exist (or a feed newly hits 5 consecutive errors).
- [ ] Duplicate cron invocations never double-send; failed sends keep items queued for retry.
- [ ] Automated test suite passes (`npm test` + `tsc --noEmit`).

---

## 14. Post-MVP Additions (Implemented)

The live service includes these refinements beyond the original MVP spec:

- **Separate `digestGroup` streams (`migrations/0002_digest_group.sql`):** Supports independent email digests on the same cadence bucket (`main` vs `extra`, both on `6h`), using `<digest_group>:`-prefixed `slot_key`s for non-`main` groups to preserve the original `UNIQUE(cadence_hours, slot_key)` constraint without rebuilding `digests` in D1. Distinct `List-Id` headers: `<bucket-6h.feedpost.local>` (`main`) and `<extra-6h.feedpost.local>` (`extra`).
- **Immediate `[1/N]` pagination:** Exceeding `MAX_ITEMS_PER_DIGEST` (`40`) dispatches all parts in the same slot (`[1/2]`, `[2/2]`, … up to `MAX_PARTS_PER_SLOT = 5` = 200 items/group/slot) with distinct `:part-N` `slot_key` and `-pN` `Message-ID` values. `Feed Errors` appear only on `[1/N]`.
- **Category overview strip & header banners:** Digest HTML/text now includes a compact category count strip below the header and `#0284c7` left-accented category banners.
- **Prefix-truncated streaming & 50-item cap:** Large full-text RSS/RDF/Atom feeds (> `512 KiB`) stream the top `512 KiB` and parse complete `<item>`/`<entry>` elements instead of failing; parsed items per feed are capped at `50` to stay inside the 10 ms CPU limit.
- **RSS 1.0 (RDF), charset sniffing & `mimetext/browser`:** Added RDF sibling-`<item>` support, linear quote-/comment-/CDATA-aware XML scanning, single-pass entity handling, `Content-Type`/XML-prolog charset decoding, RFC 5322 UTF-8 `quoted-printable` encoding (≤ 76 octets/line), and dropped `nodejs_compat` (`~250 KiB / gzip ~50 KiB`).
- **`error_notified_at` column (`migrations/0001_init.sql`):** Makes `consecutive_errors >= 5` reporting exact and one-shot per error streak, resetting on recovery (`200`/`304`).
- **`npm run stats` CLI (`scripts/stats.ts`):** Local D1 activity, idle/failing feed, and recent digest report (chosen over a public `/stats` HTTP route to keep attack surface minimal).
