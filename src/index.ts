import {
  buildFeedErrorStatement,
  buildFeedGoneStatement,
  buildFeedNotModifiedStatement,
  buildFeedSuccessStatements,
  claimDigestSlot,
  getActiveDigestGroupsForBucket,
  getDueFeeds,
  getLastRunAt,
  getNewFeedErrorsForBucket,
  getUnsentItemsForBucket,
  markDigestFailed,
  markDigestSent,
  recordLastRunAt,
  runRetentionCleanup,
  type ItemInsertRecord,
} from "./db.js";
import { buildDigestMessage } from "./digest.js";
import {
  fetchFeedWithBudget,
  INITIAL_SUBREQUEST_BUDGET,
  MIN_SUBREQUESTS_TO_START_FEED,
} from "./fetcher.js";
import { CloudflareMailer, type Mailer } from "./mailer.js";
import { parseFeed } from "./parser.js";
import {
  canonicalizeUrl,
  sha256Hex,
  truncateError,
} from "./sanitize.js";
import {
  buildSlotKey,
  calculateBackoffSeconds,
  getDueBuckets,
  getPollIntervalSeconds,
  shouldRunRetentionCleanup,
} from "./scheduler.js";
import {
  isValidCadence,
  parseRuntimeConfig,
  type CadenceHours,
  type Env,
} from "./types.js";

export interface RunOptions {
  nowSec?: number;
  dryRun?: boolean;
  forceDigest?: boolean;
  onlyBucket?: CadenceHours;
  fetchFn?: typeof fetch;
  mailer?: Mailer;
}

export interface RunSummary {
  nowSec: number;
  dryRun: boolean;
  feedsPolled: number;
  feedsSeeded: number;
  feedsTruncated: number;
  feedsNotModified: number;
  feedsErrored: number;
  feedsGone: number;
  itemsInserted: number;
  digestsSent: Array<{ cadenceHours: CadenceHours; digestGroup: string; slotKey: string; itemCount: number }>;
  digestsSkipped: Array<{ cadenceHours: CadenceHours; digestGroup: string; slotKey: string; reason: string }>;
  digestsFailed: Array<{ cadenceHours: CadenceHours; digestGroup: string; slotKey: string; error: string }>;
  retentionRan: boolean;
}

async function computeItemId(
  feedId: string,
  guid: string | null,
  url: string,
  title: string,
  publishedAt: number | null,
): Promise<string> {
  let stableKey: string;
  if (guid) {
    stableKey = guid;
  } else {
    const canonical = canonicalizeUrl(url);
    stableKey = canonical ?? `${title}|${publishedAt ?? ""}`;
  }
  return sha256Hex(`${feedId}:${stableKey}`);
}

async function timingSafeTokenEqual(a: string, b: string): Promise<boolean> {
  // Hash both inputs to fixed 32-byte digests so comparison never leaks length
  const enc = new TextEncoder();
  const [ah, bh] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const ab = new Uint8Array(ah);
  const bb = new Uint8Array(bh);
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i]! ^ bb[i]!;
  }
  return diff === 0;
}

export async function runScheduledTick(env: Env, options: RunOptions = {}): Promise<RunSummary> {
  const config = parseRuntimeConfig(env);
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const dryRun = options.dryRun ?? false;
  const mailer = options.mailer ?? new CloudflareMailer(env.SEND_EMAIL);

  const summary: RunSummary = {
    nowSec,
    dryRun,
    feedsPolled: 0,
    feedsSeeded: 0,
    feedsTruncated: 0,
    feedsNotModified: 0,
    feedsErrored: 0,
    feedsGone: 0,
    itemsInserted: 0,
    digestsSent: [],
    digestsSkipped: [],
    digestsFailed: [],
    retentionRan: false,
  };

  // 1. Poll up to MAX_FEEDS_PER_TICK due feeds with strict subrequest budgeting
  const dueFeeds = await getDueFeeds(env.DB, nowSec, config.maxFeedsPerTick);
  const budget = { remaining: INITIAL_SUBREQUEST_BUDGET };

  const flushFeedStatements = async (stmts: D1PreparedStatement[], itemInsertCount = 0): Promise<void> => {
    if (dryRun || stmts.length === 0) return;
    try {
      const results = await env.DB.batch(stmts);
      if (itemInsertCount > 0) {
        let inserted = 0;
        for (let i = 0; i < Math.min(itemInsertCount, results.length); i++) {
          inserted += results[i]?.meta?.changes ?? 0;
        }
        summary.itemsInserted += inserted;
      }
    } catch (err) {
      console.error("Failed to persist feed poll batch:", truncateError(err));
    }
  };

  for (const feed of dueFeeds) {
    if (budget.remaining < MIN_SUBREQUESTS_TO_START_FEED) {
      break;
    }

    const result = await fetchFeedWithBudget(feed.url, {
      etag: feed.etag,
      lastModified: feed.last_modified,
      maxBodyBytes: config.maxBodyBytes,
      budget,
      fetchFn: options.fetchFn,
    });

    if (result.kind === "budget_exhausted") {
      break;
    }

    summary.feedsPolled += 1;

    if (result.kind === "not_modified") {
      summary.feedsNotModified += 1;
      await flushFeedStatements([
        buildFeedNotModifiedStatement(env.DB, feed.id, {
          nowSec,
          nextPollAt: nowSec + getPollIntervalSeconds(feed.cadence_hours),
          etag: result.etag,
          lastModified: result.lastModified,
        }),
      ]);
      continue;
    }

    if (result.kind === "gone") {
      summary.feedsGone += 1;
      console.warn(`Feed ${feed.id} returned 410 Gone and was disabled`);
      await flushFeedStatements([
        buildFeedGoneStatement(env.DB, feed.id, {
          nowSec,
          error: truncateError(result.error),
        }),
      ]);
      continue;
    }

    if (result.kind === "error") {
      summary.feedsErrored += 1;
      const nextErrors = feed.consecutive_errors + 1;
      const backoff = calculateBackoffSeconds(nextErrors, result.retryAfter, nowSec);
      await flushFeedStatements([
        buildFeedErrorStatement(env.DB, feed.id, {
          nowSec,
          nextPollAt: nowSec + backoff,
          consecutiveErrors: nextErrors,
          error: truncateError(result.error),
        }),
      ]);
      continue;
    }

    // result.kind === "ok"
    try {
      const parsed = parseFeed(result.body, result.finalUrl, result.contentType, config.maxSummaryChars, {
        truncated: result.truncated,
      });
      const isInitialSeed = feed.seeded_at === null;
      const itemRecords: ItemInsertRecord[] = [];
      const seenInBatch = new Set<string>();

      for (const item of parsed.items) {
        const id = await computeItemId(feed.id, item.guid, item.url, item.title, item.publishedAt);
        if (seenInBatch.has(id)) continue;
        seenInBatch.add(id);
        itemRecords.push({
          id,
          feedId: feed.id,
          guid: item.guid,
          url: item.url,
          title: item.title,
          author: item.author,
          summary: item.summary,
          publishedAt: item.publishedAt,
          fetchedAt: nowSec,
          // First successful fetch seeds baseline items as already seen (no backfill spam)
          sentAt: isInitialSeed ? nowSec : null,
        });
      }

      if (result.truncated) {
        summary.feedsTruncated += 1;
        console.warn(`Feed ${feed.id} exceeded ${Math.round(config.maxBodyBytes / 1024)} KiB; parsed top prefix (${parsed.items.length} items)`);
      }
      if (isInitialSeed) summary.feedsSeeded += 1;
      if (dryRun) {
        summary.itemsInserted += itemRecords.length;
      }

      const feedStmts = buildFeedSuccessStatements(env.DB, feed.id, {
        nowSec,
        nextPollAt: nowSec + getPollIntervalSeconds(feed.cadence_hours),
        etag: result.etag,
        lastModified: result.lastModified,
        seededAt: feed.seeded_at ?? nowSec,
        items: itemRecords,
      });
      await flushFeedStatements(feedStmts, itemRecords.length);
    } catch (err) {
      summary.feedsErrored += 1;
      const nextErrors = feed.consecutive_errors + 1;
      const backoff = calculateBackoffSeconds(nextErrors, null, nowSec);
      await flushFeedStatements([
        buildFeedErrorStatement(env.DB, feed.id, {
          nowSec,
          nextPollAt: nowSec + backoff,
          consecutiveErrors: nextErrors,
          error: truncateError(err),
        }),
      ]);
    }
  }

  // 2. Check due cadence buckets (at localMinute === 0 outside quiet hours, or forced)
  const dueBuckets = getDueBuckets(nowSec, {
    timezone: config.timezone,
    offsetHours: config.offsetHours,
    quietHoursStart: config.quietHoursStart,
    quietHoursEnd: config.quietHoursEnd,
    force: options.forceDigest,
    onlyBucket: options.onlyBucket,
  });

  for (const cadenceHours of dueBuckets) {
    const slotKey = buildSlotKey(cadenceHours, nowSec, config.timezone, Boolean(options.forceDigest));
    const activeGroups = await getActiveDigestGroupsForBucket(env.DB, cadenceHours);

    if (activeGroups.length === 0) {
      summary.digestsSkipped.push({ cadenceHours, digestGroup: "main", slotKey, reason: "empty" });
      continue;
    }

    const MAX_PARTS_PER_SLOT = 5;

    for (const digestGroup of activeGroups) {
      const { items: allItems, overflowCount: remainingAfterCap } = await getUnsentItemsForBucket(
        env.DB,
        cadenceHours,
        config.maxItemsPerDigest * MAX_PARTS_PER_SLOT,
        digestGroup,
      );
      const allFeedErrors = await getNewFeedErrorsForBucket(env.DB, cadenceHours, digestGroup);

      if (allItems.length === 0 && allFeedErrors.length === 0) {
        summary.digestsSkipped.push({ cadenceHours, digestGroup, slotKey, reason: "empty" });
        continue;
      }

      if (!config.senderAddress || !config.recipientAddress) {
        summary.digestsSkipped.push({
          cadenceHours,
          digestGroup,
          slotKey,
          reason: "missing_email_secrets",
        });
        continue;
      }

      // Split into immediate paginated parts ([1/N], [2/N], ...) so backlogs never snowball
      const itemChunks: typeof allItems[] = [];
      for (let i = 0; i < allItems.length; i += config.maxItemsPerDigest) {
        itemChunks.push(allItems.slice(i, i + config.maxItemsPerDigest));
      }
      if (itemChunks.length === 0) {
        // Error-only digest (0 items, >= 1 newly errored feed)
        itemChunks.push([]);
      }

      const totalParts = itemChunks.length;
      const groupSlotKey = digestGroup === "main" ? slotKey : `${digestGroup}:${slotKey}`;

      for (let partIdx = 0; partIdx < totalParts; partIdx++) {
        const partNumber = partIdx + 1;
        const partItems = itemChunks[partIdx]!;
        const isFirst = partIdx === 0;
        const isLast = partIdx === totalParts - 1;
        const partFeedErrors = isFirst ? allFeedErrors : [];
        const partOverflow = isLast ? remainingAfterCap : 0;
        const part = totalParts > 1 ? { index: partNumber, total: totalParts } : undefined;
        const partSlotKey = partNumber === 1 ? groupSlotKey : `${groupSlotKey}:part-${partNumber}`;

        const digestMsg = buildDigestMessage({
          cadenceHours,
          digestGroup,
          slotKey,
          part,
          items: partItems,
          overflowCount: partOverflow,
          feedErrors: partFeedErrors,
          timezone: config.timezone,
          senderName: config.senderName,
          senderAddress: config.senderAddress,
          recipientAddress: config.recipientAddress,
          nowSec,
        });

        if (dryRun) {
          summary.digestsSkipped.push({ cadenceHours, digestGroup, slotKey: partSlotKey, reason: "dry_run" });
          continue;
        }

        const claim = await claimDigestSlot(env.DB, {
          cadenceHours,
          digestGroup,
          slotKey: partSlotKey,
          itemCount: partItems.length,
          subject: digestMsg.subject,
          nowSec,
        });

        if (!claim) {
          summary.digestsSkipped.push({ cadenceHours, digestGroup, slotKey: partSlotKey, reason: "already_processed" });
          if (partNumber === 1) {
            break;
          }
          continue;
        }

        try {
          await mailer.sendDigest(digestMsg);
        } catch (err) {
          const msg = truncateError(err);
          await markDigestFailed(env.DB, claim.digestId, msg);
          summary.digestsFailed.push({ cadenceHours, digestGroup, slotKey: partSlotKey, error: msg });
          // Stop emitting further parts in this run if sending failed; remaining items stay queued
          break;
        }

        // Separate send from DB finalization so a transient D1 failure never wrongly marks a sent email as failed
        try {
          await markDigestSent(
            env.DB,
            claim.digestId,
            partItems.map((item) => item.id),
            partFeedErrors.map((err) => err.id),
            nowSec,
          );
          summary.digestsSent.push({ cadenceHours, digestGroup, slotKey: partSlotKey, itemCount: partItems.length });
        } catch (err) {
          const msg = truncateError(err);
          console.error(`Digest ${claim.digestId} sent but markDigestSent failed:`, msg);
          summary.digestsFailed.push({
            cadenceHours,
            digestGroup,
            slotKey: partSlotKey,
            error: `Email sent but DB update failed: ${msg}`,
          });
          break;
        }
      }
    }
  }

  // 3. Daily retention cleanup (runs at 03:00 local time)
  if (!dryRun && shouldRunRetentionCleanup(nowSec, config.timezone)) {
    await runRetentionCleanup(env.DB, nowSec);
    summary.retentionRan = true;
  }

  // 4. Record heartbeat timestamp for /health
  if (!dryRun) {
    await recordLastRunAt(env.DB, nowSec);
  }

  return summary;
}

export async function handleFetch(request: Request, env: Env, options?: RunOptions): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET" && url.pathname === "/health") {
    const lastRunAt = await getLastRunAt(env.DB).catch(() => null);
    return Response.json({ ok: true, lastRunAt });
  }

  if (request.method === "POST" && url.pathname === "/admin/run") {
    const configuredToken = env.ADMIN_TOKEN?.trim();
    if (!configuredToken) {
      return new Response("Not Found", { status: 404 });
    }

    const authHeader = request.headers.get("authorization") ?? "";
    const match = /^Bearer\s+(.+)$/i.exec(authHeader);
    const providedToken = match ? match[1]!.trim() : "";
    if (!providedToken || !(await timingSafeTokenEqual(providedToken, configuredToken))) {
      return new Response("Unauthorized", { status: 401 });
    }

    const dryRun = url.searchParams.get("dryRun") === "1";
    const forceDigest = url.searchParams.get("forceDigest") === "1";
    const rawBucket = url.searchParams.get("bucket");
    let onlyBucket: CadenceHours | undefined;
    if (rawBucket !== null) {
      const parsed = Number.parseInt(rawBucket, 10);
      if (!isValidCadence(parsed)) {
        return Response.json({ error: "bucket must be one of 4, 6, 8, 12" }, { status: 400 });
      }
      onlyBucket = parsed;
    }

    const result = await runScheduledTick(env, {
      ...options,
      dryRun,
      forceDigest,
      onlyBucket,
    });
    return Response.json(result);
  }

  return new Response("Not Found", { status: 404 });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleFetch(request, env);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runScheduledTick(env));
  },
} satisfies ExportedHandler<Env>;
