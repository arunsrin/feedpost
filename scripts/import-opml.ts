import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { decodeEntities, normalizeFeedUrl } from "../src/sanitize.js";
import {
  isValidCadence,
  type CadenceHours,
  type FeedConfig,
  type FeedsConfigFile,
} from "../src/types.js";

export interface OpmlFeedEntry {
  url: string;
  title: string;
  category?: string;
}

export interface OpmlParseResult {
  entries: OpmlFeedEntry[];
  skippedInvalid: number;
  duplicatesInOpml: number;
}

export interface OpmlMergeResult {
  config: FeedsConfigFile;
  added: FeedConfig[];
  skippedExisting: number;
  duplicatesInOpml: number;
  skippedInvalid: number;
  missingFromOpml: FeedConfig[];
}

function parseXmlAttributes(attrString: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(attrString)) !== null) {
    const key = match[1]!.toLowerCase();
    attrs[key] = decodeEntities(match[2] ?? match[3] ?? "").trim();
  }
  return attrs;
}

export function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 48)
    .replace(/^-+|-+$/g, "");
}

export function generateFeedId(urlStr: string, existingIds: Set<string>): string {
  let base = "feed";
  try {
    const url = new URL(urlStr);
    const host = url.hostname.replace(/^www\./i, "");
    const hostPart = host.split(".").slice(0, -1).join("-") || host;
    const pathPart = url.pathname
      .replace(/\.(xml|rss|atom|json)$/i, "")
      .replace(/^\/+|\/+$/g, "");
    const combined = pathPart && !["feed", "rss", "atom", "index"].includes(pathPart.toLowerCase())
      ? `${hostPart}-${pathPart}`
      : hostPart;
    base = slugify(combined) || slugify(host) || "feed";
  } catch {
    base = slugify(urlStr) || "feed";
  }

  let candidate = base;
  let suffix = 2;
  while (existingIds.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  existingIds.add(candidate);
  return candidate;
}

export function parseOpml(xml: string): OpmlParseResult {
  const withoutComments = xml.replace(/<!--[\s\S]*?-->/g, "");
  const tokenRe = /<\/\s*outline\s*>|<\s*outline\b((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)\s*>/gi;

  const folderStack: string[] = [];
  const seenUrls = new Set<string>();
  const entries: OpmlFeedEntry[] = [];
  let skippedInvalid = 0;
  let duplicatesInOpml = 0;

  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(withoutComments)) !== null) {
    const full = match[0]!;
    if (full.startsWith("</")) {
      folderStack.pop();
      continue;
    }

    const attrRaw = match[1] ?? "";
    const selfClosing = match[2] === "/";
    const attrs = parseXmlAttributes(attrRaw);
    const rawXmlUrl = attrs.xmlurl;

    if (!rawXmlUrl) {
      // Folder outline node
      if (!selfClosing) {
        const folderName = (attrs.title || attrs.text || "").trim();
        folderStack.push(folderName);
      }
      continue;
    }

    const normalizedUrl = normalizeFeedUrl(rawXmlUrl);
    if (!normalizedUrl) {
      skippedInvalid += 1;
      if (!selfClosing) folderStack.push("");
      continue;
    }

    if (seenUrls.has(normalizedUrl)) {
      duplicatesInOpml += 1;
      if (!selfClosing) folderStack.push("");
      continue;
    }
    seenUrls.add(normalizedUrl);

    const categoryParts = folderStack.map((part) => part.trim()).filter(Boolean);
    const category = categoryParts.length > 0 ? categoryParts.join("/") : undefined;
    const title = (attrs.title || attrs.text || "").trim() || new URL(normalizedUrl).hostname;

    entries.push({ url: normalizedUrl, title, category });

    if (!selfClosing) {
      // Feed outline with optional children; push empty label so closing tag pops cleanly
      folderStack.push("");
    }
  }

  return { entries, skippedInvalid, duplicatesInOpml };
}

export function mergeOpmlIntoConfig(
  existingConfig: FeedsConfigFile,
  opmlXml: string,
): OpmlMergeResult {
  const defaultCadence: CadenceHours = isValidCadence(existingConfig.defaultCadenceHours)
    ? existingConfig.defaultCadenceHours
    : 12;

  const parsed = parseOpml(opmlXml);
  const existingByUrl = new Map<string, FeedConfig>();
  const existingIds = new Set<string>();

  for (const feed of existingConfig.feeds) {
    const norm = normalizeFeedUrl(feed.url) ?? feed.url;
    existingByUrl.set(norm, feed);
    existingIds.add(feed.id);
  }

  const nextFeeds = existingConfig.feeds.map((f) => ({ ...f }));
  const added: FeedConfig[] = [];
  const opmlUrlSet = new Set<string>();
  let skippedExisting = 0;

  for (const entry of parsed.entries) {
    opmlUrlSet.add(entry.url);
    if (existingByUrl.has(entry.url)) {
      // Non-destructive: preserve existing feed's cadenceHours, title, enabled, and category
      skippedExisting += 1;
      continue;
    }

    const newFeed: FeedConfig = {
      id: generateFeedId(entry.url, existingIds),
      url: entry.url,
      title: entry.title,
      cadenceHours: defaultCadence,
      ...(entry.category ? { category: entry.category } : {}),
      enabled: true,
    };
    nextFeeds.push(newFeed);
    added.push(newFeed);
  }

  const missingFromOpml = existingConfig.feeds.filter((feed) => {
    const norm = normalizeFeedUrl(feed.url) ?? feed.url;
    return !opmlUrlSet.has(norm);
  });

  return {
    config: {
      ...existingConfig,
      feeds: nextFeeds,
    },
    added,
    skippedExisting,
    duplicatesInOpml: parsed.duplicatesInOpml,
    skippedInvalid: parsed.skippedInvalid,
    missingFromOpml,
  };
}

function loadConfig(configPath: string): FeedsConfigFile {
  if (!existsSync(configPath)) {
    return {
      timezone: "Asia/Kolkata",
      defaultCadenceHours: 12,
      quietHours: { start: 0, end: 6 },
      maxItemsPerDigest: 40,
      maxSummaryChars: 320,
      feeds: [],
    };
  }
  const raw = readFileSync(configPath, "utf8");
  return JSON.parse(raw) as FeedsConfigFile;
}

function runCli(argv: string[]): void {
  const args = argv.slice(2);
  let dryRun = false;
  let configPath = path.resolve(process.cwd(), "feeds.json");
  let opmlPath: string | null = null;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--config") {
      const next = args[i + 1];
      if (!next) {
        console.error("Missing value for --config flag");
        process.exit(1);
      }
      configPath = path.resolve(process.cwd(), next);
      i += 1;
    } else if (!arg.startsWith("-")) {
      opmlPath = path.resolve(process.cwd(), arg);
    }
  }

  if (!opmlPath) {
    console.error("Usage: npm run import-opml -- <path-to-file.opml> [--dry-run] [--config feeds.json]");
    process.exit(1);
  }

  if (!existsSync(opmlPath)) {
    console.error(`OPML file not found: ${opmlPath}`);
    process.exit(1);
  }

  const existingConfig = loadConfig(configPath);
  const opmlXml = readFileSync(opmlPath, "utf8");
  if (!/<opml[\s>]/i.test(opmlXml) && !/<outline[\s>]/i.test(opmlXml)) {
    console.error(`File does not appear to be valid OPML (missing <opml> / <outline>): ${opmlPath}`);
    process.exit(1);
  }
  const result = mergeOpmlIntoConfig(existingConfig, opmlXml);

  console.log(`OPML import summary${dryRun ? " (dry run)" : ""}:`);
  console.log(`  Added:              ${result.added.length}`);
  console.log(`  Skipped (existing): ${result.skippedExisting}`);
  console.log(`  Duplicates in OPML: ${result.duplicatesInOpml}`);
  console.log(`  Skipped (invalid):  ${result.skippedInvalid}`);
  console.log(`  Total in config:    ${result.config.feeds.length}`);

  if (result.added.length > 0) {
    console.log("\nAdded feeds:");
    for (const feed of result.added) {
      const cat = feed.category ? ` [${feed.category}]` : "";
      console.log(`  + ${feed.id}: ${feed.title}${cat} (${feed.cadenceHours}h)`);
    }
  }

  if (result.missingFromOpml.length > 0) {
    console.log("\nPresent in feeds.json but absent from OPML (kept untouched):");
    for (const feed of result.missingFromOpml) {
      console.log(`  ~ ${feed.id}: ${feed.title} (${feed.url})`);
    }
  }

  if (!dryRun) {
    writeFileSync(configPath, `${JSON.stringify(result.config, null, 2)}\n`, "utf8");
    console.log(`\nWrote ${configPath}`);
  } else {
    console.log("\nDry run complete; no files were modified.");
  }
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  runCli(process.argv);
}
