# feedpost

A private, zero-UI, personal RSS/Atom/JSON Feed → batched email digest service built for **Cloudflare Workers Free tier** (`*/15 * * * *` cron, D1 SQLite, native `send_email` binding).

See [SPEC.md](./SPEC.md) for the full design and capacity math.

## Features

- Polls up to **10 feeds per 15-minute tick** with conditional `GET` (`ETag` / `If-Modified-Since`), manual redirect budgeting (`≤ 40` subrequests), `512 KiB` streaming body cap, and exponential backoff (`410 Gone` auto-disables).
- Supports **RSS 2.0**, **Atom 1.0**, and **JSON Feed 1.1**.
- **First-poll seeding** marks existing items as already seen so importing ~100 feeds sends **0 backfill emails**.
- **Per-feed digest buckets** (`4`, `6`, `8`, or `12` hours) aligned to `Asia/Kolkata` (`DIGEST_OFFSET_HOURS=8` → `08:00/12:00/16:00/20:00` for `4h`, `08:00/14:00/20:00` for `6h`, `08:00/16:00` for `8h`, `08:00/20:00` for `12h`) with quiet hours (`00:00–06:00` IST).
- Clean **`multipart/alternative`** (plain text + dark/light-friendly HTML) emails via `mimetext`, `Auto-Submitted: auto-generated`, and per-bucket `List-Id` headers for easy Gmail labeling.
- Idempotent `slot_key` tracking prevents duplicate sends; send failures leave items queued (`sent_at IS NULL`) for retry.
- Reports feeds that hit `5` consecutive errors once inside their bucket digest (resets on recovery).
- Daily retention cleanup at `03:00` IST (`sent` items > 90 days, digests > 180 days).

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

# Run worker locally with scheduled() trigger testing
npm run dev
# In another PowerShell window:
Invoke-RestMethod "http://localhost:8787/__scheduled?cron=*/15+*+*+*+*"
```

## One-Time Cloudflare Setup

1. **Onboard a dedicated sending subdomain** (so existing apex MX records stay untouched):
   - Cloudflare Dashboard → **Compute & AI → Email Service → Email Sending → Onboard Domain** (e.g. `digest.arunsr.in`).
   - Cloudflare auto-creates the required SPF, DKIM, and bounce MX records on that subdomain.
2. **Verify your destination Gmail address** (required on Workers Free tier):
   - Cloudflare Dashboard → **Email Routing → Destination Addresses** → add and confirm your Gmail address.
3. **Create the D1 database** and paste the returned `database_id` into [wrangler.jsonc](./wrangler.jsonc):
   ```powershell
   npx wrangler d1 create feedpost-db
   ```
4. **Apply the schema migration**:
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
- `POST /admin/run` — Optional manual trigger protected by `Authorization: Bearer <ADMIN_TOKEN>`. Disabled (`404`) when `ADMIN_TOKEN` is unset. Supports `?dryRun=1`, `?forceDigest=1`, and `?bucket=4|6|8|12`.

## Updating Subscriptions

Edit `feeds.json` directly (e.g. tune per-feed `cadenceHours` to `4`, `6`, `8`, or `12`, set `enabled: false`, or refine `category`/`title`), or re-run `npm run import-opml -- path\to\export.opml` (non-destructive merge preserves existing overrides), then run:

```powershell
npm run sync
```

Removed feeds are soft-disabled (`enabled = 0`) so seen-item history is preserved.
