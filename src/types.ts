export const VALID_CADENCES = [4, 6, 8, 12] as const;
export type CadenceHours = (typeof VALID_CADENCES)[number];

export function isValidCadence(value: unknown): value is CadenceHours {
  return typeof value === "number" && (VALID_CADENCES as readonly number[]).includes(value);
}

export interface FeedConfig {
  id: string;
  url: string;
  title: string;
  cadenceHours: CadenceHours;
  digestGroup?: string;
  category?: string;
  enabled: boolean;
}

export interface FeedsConfigFile {
  timezone: string;
  defaultCadenceHours: CadenceHours;
  quietHours: {
    start: number;
    end: number;
  };
  maxItemsPerDigest: number;
  maxSummaryChars: number;
  feeds: FeedConfig[];
}

export interface Env {
  DB: D1Database;
  SEND_EMAIL: SendEmail;
  SENDER_ADDRESS: string;
  RECIPIENT_ADDRESS: string;
  ADMIN_TOKEN?: string;
  DIGEST_TIMEZONE?: string;
  DIGEST_OFFSET_HOURS?: string;
  QUIET_HOURS_START?: string;
  QUIET_HOURS_END?: string;
  SENDER_NAME?: string;
  MAX_FEEDS_PER_TICK?: string;
  MAX_BODY_BYTES?: string;
  MAX_ITEMS_PER_DIGEST?: string;
  MAX_SUMMARY_CHARS?: string;
}

export interface RuntimeConfig {
  timezone: string;
  offsetHours: number;
  quietHoursStart: number;
  quietHoursEnd: number;
  senderName: string;
  senderAddress: string;
  recipientAddress: string;
  maxFeedsPerTick: number;
  maxBodyBytes: number;
  maxItemsPerDigest: number;
  maxSummaryChars: number;
}

function parseIntOrDefault(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function parseRuntimeConfig(env: Env): RuntimeConfig {
  return {
    timezone: env.DIGEST_TIMEZONE?.trim() || "Asia/Kolkata",
    offsetHours: parseIntOrDefault(env.DIGEST_OFFSET_HOURS, 8),
    quietHoursStart: parseIntOrDefault(env.QUIET_HOURS_START, 0),
    quietHoursEnd: parseIntOrDefault(env.QUIET_HOURS_END, 6),
    senderName: env.SENDER_NAME?.trim() || "feedpost",
    senderAddress: env.SENDER_ADDRESS?.trim() || "",
    recipientAddress: env.RECIPIENT_ADDRESS?.trim() || "",
    maxFeedsPerTick: Math.max(1, parseIntOrDefault(env.MAX_FEEDS_PER_TICK, 10)),
    maxBodyBytes: Math.max(1024, parseIntOrDefault(env.MAX_BODY_BYTES, 524_288)),
    maxItemsPerDigest: Math.max(1, parseIntOrDefault(env.MAX_ITEMS_PER_DIGEST, 40)),
    maxSummaryChars: Math.max(0, parseIntOrDefault(env.MAX_SUMMARY_CHARS, 320)),
  };
}

export interface FeedRow {
  id: string;
  url: string;
  title: string;
  category: string | null;
  cadence_hours: CadenceHours;
  digest_group: string;
  enabled: number;
  etag: string | null;
  last_modified: string | null;
  seeded_at: number | null;
  last_polled_at: number | null;
  next_poll_at: number;
  consecutive_errors: number;
  last_error: string | null;
  error_notified_at: number | null;
}

export interface UnsentItemRow {
  id: string;
  feed_id: string;
  feed_title: string;
  feed_category: string | null;
  url: string;
  title: string;
  author: string | null;
  summary: string | null;
  published_at: number | null;
  fetched_at: number;
}

export interface FeedErrorRow {
  id: string;
  title: string;
  url: string;
  consecutive_errors: number;
  last_error: string | null;
}

export interface ParsedItem {
  guid: string | null;
  url: string;
  title: string;
  author: string | null;
  summary: string | null;
  publishedAt: number | null;
}

export interface ParsedFeed {
  format: "rss" | "atom" | "json";
  title: string | null;
  items: ParsedItem[];
}

export interface DigestMessage {
  fromName: string;
  fromAddress: string;
  toAddress: string;
  subject: string;
  text: string;
  html: string;
  listId: string;
  messageId: string;
  date: Date;
}
