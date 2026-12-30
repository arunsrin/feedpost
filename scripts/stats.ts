import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

interface CategoryStatRow {
  digest_group: string;
  category: string;
  total: number;
  updated: number;
  not_updated: number;
  failing: number;
  new_items: number;
}

interface FailingFeedRow {
  id: string;
  digest_group: string;
  category: string;
  consecutive_errors: number;
  last_error: string;
}

interface DigestSummaryRow {
  id: number;
  digest_group: string;
  slot_key: string;
  item_count: number;
  status: string;
  sent_utc: string | null;
}

function runD1Json<T>(sql: string, dbName: string, isLocal: boolean): T[][] {
  const req = createRequire(import.meta.url);
  const wranglerBin = req.resolve("wrangler/bin/wrangler.js");
  const targetFlag = isLocal ? "--local" : "--remote";
  const result = spawnSync(
    process.execPath,
    [wranglerBin, "d1", "execute", dbName, targetFlag, "--json", "--command", sql],
    { encoding: "utf8", shell: false },
  );

  if (result.error) throw result.error;
  if (result.status !== 0) {
    console.error(result.stderr || result.stdout);
    process.exit(result.status ?? 1);
  }

  const parsed = JSON.parse(result.stdout) as Array<{ results: T[] }>;
  return parsed.map((entry) => entry.results ?? []);
}

function printGroupTable(group: string, rows: CategoryStatRow[]): void {
  const total = rows.reduce((s, r) => s + r.total, 0);
  const updated = rows.reduce((s, r) => s + r.updated, 0);
  const notUpdated = rows.reduce((s, r) => s + r.not_updated, 0);
  const failing = rows.reduce((s, r) => s + r.failing, 0);
  const newItems = rows.reduce((s, r) => s + r.new_items, 0);

  console.log(`\n=== ${group} (${total} active · ${failing} failing · ${newItems} new items) ===`);
  console.log(
    `${"Category".padEnd(22)} ${"Total".padStart(5)} ${"Upd".padStart(5)} ${"Idle".padStart(5)} ${"Fail".padStart(5)} ${"Items".padStart(6)}`,
  );
  console.log("-".repeat(54));
  for (const r of rows) {
    console.log(
      `${r.category.padEnd(22)} ${String(r.total).padStart(5)} ${String(r.updated).padStart(5)} ${String(r.not_updated).padStart(5)} ${String(r.failing).padStart(5)} ${String(r.new_items).padStart(6)}`,
    );
  }
  console.log("-".repeat(54));
  console.log(
    `${"TOTAL".padEnd(22)} ${String(total).padStart(5)} ${String(updated).padStart(5)} ${String(notUpdated).padStart(5)} ${String(failing).padStart(5)} ${String(newItems).padStart(6)}`,
  );
}

function main(): void {
  const args = process.argv.slice(2);
  const isLocal = args.includes("--local");
  const dbName = "feedpost-db";
  let days = 2;
  const daysIdx = args.indexOf("--days");
  if (daysIdx !== -1 && args[daysIdx + 1]) {
    const parsed = Number.parseInt(args[daysIdx + 1]!, 10);
    if (Number.isFinite(parsed) && parsed > 0) days = parsed;
  }

  const cutoffSec = Math.floor(Date.now() / 1000) - days * 86400;

  const sql = [
    `SELECT f.digest_group, f.category, COUNT(DISTINCT f.id) AS total, ` +
      `COUNT(DISTINCT CASE WHEN EXISTS (SELECT 1 FROM items i WHERE i.feed_id = f.id AND (i.digest_id IS NOT NULL OR i.sent_at IS NULL) AND COALESCE(i.published_at, i.fetched_at) >= ${cutoffSec}) THEN f.id END) AS updated, ` +
      `COUNT(DISTINCT CASE WHEN NOT EXISTS (SELECT 1 FROM items i WHERE i.feed_id = f.id AND (i.digest_id IS NOT NULL OR i.sent_at IS NULL) AND COALESCE(i.published_at, i.fetched_at) >= ${cutoffSec}) AND f.last_error IS NULL THEN f.id END) AS not_updated, ` +
      `COUNT(DISTINCT CASE WHEN f.last_error IS NOT NULL THEN f.id END) AS failing, ` +
      `COALESCE((SELECT COUNT(*) FROM items i2 JOIN feeds f2 ON f2.id = i2.feed_id WHERE f2.digest_group = f.digest_group AND f2.category = f.category AND f2.enabled = 1 AND (i2.digest_id IS NOT NULL OR i2.sent_at IS NULL) AND COALESCE(i2.published_at, i2.fetched_at) >= ${cutoffSec}), 0) AS new_items ` +
      `FROM feeds f WHERE f.enabled = 1 GROUP BY f.digest_group, f.category ORDER BY f.digest_group, f.category;`,
    `SELECT id, digest_group, category, consecutive_errors, last_error FROM feeds WHERE enabled = 1 AND last_error IS NOT NULL ORDER BY consecutive_errors DESC, id;`,
    `SELECT id, digest_group, slot_key, item_count, status, datetime(sent_at, 'unixepoch') AS sent_utc FROM digests ORDER BY id DESC LIMIT 8;`,
  ].join(" ");

  const [catRows = [], failRows = [], digestRows = []] = runD1Json<unknown>(sql, dbName, isLocal) as [
    CategoryStatRow[],
    FailingFeedRow[],
    DigestSummaryRow[],
  ];

  console.log(`feedpost stats (window: last ${days}d, source: ${isLocal ? "local" : "remote"} D1)`);

  const groups = [...new Set(catRows.map((r) => r.digest_group))];
  for (const group of groups) {
    printGroupTable(
      group,
      catRows.filter((r) => r.digest_group === group),
    );
  }

  if (failRows.length > 0) {
    console.log(`\n=== Failing Feeds (${failRows.length}) ===`);
    for (const f of failRows) {
      console.log(`  - ${f.id} [${f.digest_group}/${f.category}] (${f.consecutive_errors}x): ${f.last_error}`);
    }
  } else {
    console.log("\nNo failing feeds.");
  }

  if (digestRows.length > 0) {
    console.log("\n=== Recent Digests ===");
    for (const d of digestRows) {
      console.log(`  #${d.id} [${d.digest_group}] ${d.slot_key} — ${d.item_count} items (${d.status}${d.sent_utc ? ` @ ${d.sent_utc} UTC` : ""})`);
    }
  }
}

main();
