# feedpost

A zero-UI, personal RSS/Atom/JSON Feed → batched email digest service built for **Cloudflare Workers Free tier** (`*/15 * * * *` cron, D1 SQLite, native `send_email` binding).

See [SPEC.md](./SPEC.md) for the original design and post-MVP evolution, and [AGENTS.md](./AGENTS.md) for repository conventions and operational gotchas.

## Features

- **Polling & Free-Tier Safety:** Polls up to **10 feeds per 15-minute tick** (`160 feeds / 4h` cycle) with conditional `GET` (`ETag` / `If-Modified-Since`), manual redirect budgeting (`≤ 40` subrequests, stripping validators cross-origin), exponential backoff (`410 Gone` auto-disables), and per-feed D1 batch isolation.
- **Prefix-Truncated Oversized XML:** Streams up to **`512 KiB`** per feed without aborting early on `Content-Length`, parsing all complete `<item>`/`<entry>` elements from the top prefix of large full-text RSS/RDF/Atom feeds (Substack, Ghost, Buttondown, OpenAI, etc.) and capping at **50 items/feed** for CPU safety.
- **Formats & Encoding:** Supports **RSS 2.0**, **RSS 1.0 (RDF)**, **Atom 1.0**, and **JSON Feed 1.1**, with linear comment/CDATA/quote-aware XML scanning, single-pass entity handling, and `Content-Type`/XML-prolog charset decoding.
- **Zero-Backfill First-Poll Seeding:** First successful poll marks existing items as already seen so importing dozens of feeds sends **0 backfill emails**.
- **Separate Digest Groups (`digestGroup`):** Multiple independent email streams can share the same cadence bucket (`main` vs `extra`, both on `6h` at `08:00`, `14:00`, `20:00` IST) with distinct subjects and `List-Id` headers for Gmail filtering:
  - `main`: `[feedpost · 6h] …` · `List-Id: <bucket-6h.feedpost.local>`
  - `extra`: `[feedpost · extra · 6h] …` · `List-Id: <extra-6h.feedpost.local>`
- **Category Grouping & Headers:** Groups items by category then feed title, with a compact category overview strip below the header and `#0284c7` left-accented category banners with item counts (HTML & plain text, light/dark-mode friendly).
- **Immediate `[1/N]` Pagination:** When a group exceeds `MAX_ITEMS_PER_DIGEST` (`40`), sends all parts immediately in the same slot (`[1/2]`, `[2/2]`, … up to `MAX_PARTS_PER_SLOT = 5` = 200 items/group/slot) with distinct `:part-N` `slot_key` and `-pN` `Message-ID` values so backlogs never snowball. `Feed Errors` appear only on `[1/N]`.
- **RFC 5322 Email Quality:** `multipart/alternative` (plain text + HTML) via `mimetext/browser` (no `nodejs_compat` needed) with UTF-8 `quoted-printable` encoding (lines ≤ 76 octets), `+0000` `Date`, and `Auto-Submitted: auto-generated`.
- **Reliability & Retention:** Idempotent `(cadence_hours, digest_group, slot_key)` claiming prevents duplicates; failed sends leave items queued (`sent_at IS NULL`) for retry; feeds hitting `5` consecutive errors report once per streak (resetting on recovery); daily retention cleanup runs at `03:00` IST (`sent` items > 90 days, digests > 180 days).

## Local Development (Windows PowerShell)

```powershell
npm install
npm run typecheck
npm test

# Import an OPML file (preview first with --dry-run)
npm run import-opml -- .\import.xml --dry-run
npm run import-opml -- .\import.xml

# Initialize local D1 & sync feeds
npm run db:migrate:local
npm run sync -- --local

# Inspect live feed activity, idle/failing feeds, and recent digests
npm run stats
npm run stats -- --days 7
npm run stats -- --local

# Run worker locally with scheduled() trigger testing
npm run dev
# In another PowerShell window:
Invoke-RestMethod "http://localhost:8787/__scheduled?cron=*/15+*+*+*+*"
```

## One-Time Cloudflare Setup

1. **Onboard a dedicated sending subdomain** (so existing apex MX records stay untouched):
   - Cloudflare Dashboard → **Compute & AI → Email Service → Email Sending → Onboard Domain** (e.g. `digest.arunsr.in`).
   - Cloudflare auto-creates SPF, DKIM, and bounce MX records on that subdomain.
2. **Verify your destination Gmail address** (required on Workers Free tier):
   - Cloudflare Dashboard → **Email Routing → Destination Addresses** → add and confirm your Gmail address.
3. **Create the D1 database** and paste the returned `database_id` into [wrangler.jsonc](./wrangler.jsonc):
   ```powershell
   npx wrangler d1 create feedpost-db
   ```
4. **Apply all schema migrations** (`0001_init.sql`, `0002_digest_group.sql`):
   ```powershell
   npm run db:migrate:remote
   ```
5. **Set Worker secrets** (never committed to git):
   ```powershell
   npx wrangler secret put SENDER_ADDRESS     # e.g. digest@digest.arunsr.in
   npx wrangler secret put RECIPIENT_ADDRESS  # your verified Gmail address
   npx wrangler secret put ADMIN_TOKEN        # optional; enables POST /admin/run
   ```
6. **Sync subscriptions & deploy**:
   ```powershell
   npm run sync
   npm run deploy
   ```

## HTTP Endpoints

- `GET /health` — Generic heartbeat (`{ ok: true, lastRunAt }`, no feed URLs/counts/emails).
- `POST /admin/run` — Optional manual trigger protected by `Authorization: Bearer <ADMIN_TOKEN>` (SHA-256 constant-time check). Disabled (`404`) when `ADMIN_TOKEN` is unset. Supports `?dryRun=1`, `?forceDigest=1`, and `?bucket=4|6|8|12`.

## Updating Subscriptions

Edit [feeds.json](./feeds.json) directly (tune `cadenceHours` to `4|6|8|12`, `digestGroup` to `main|extra`, `category`, `title`, or `enabled`), or merge an OPML export with `npm run import-opml -- path\to\export.opml`, then run:

```powershell
npm run sync
```

Removed feeds are soft-disabled (`enabled = 0`) so seen-item history is preserved. Changing only `feeds.json` requires `npm run sync`, **not** `npm run deploy`.

*(Currently **147** active feeds: **88** `main`, **59** `extra`, all on `6h` cadence — `08:00`, `14:00`, `20:00` IST with quiet hours `00:00–06:00` IST rolling overnight items into `08:00`.)*
