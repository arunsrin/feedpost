import { VALID_CADENCES, type CadenceHours } from "./types.js";

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  offsetStr: string; // e.g. '+05:30'
}

const POLL_INTERVAL_SECONDS: Record<CadenceHours, number> = {
  4: 3 * 3600,
  6: 4 * 3600,
  8: 6 * 3600,
  12: 6 * 3600,
};

export function getPollIntervalSeconds(cadenceHours: CadenceHours): number {
  return POLL_INTERVAL_SECONDS[cadenceHours];
}

function normalizeOffsetLabel(raw: string): string {
  if (!raw || raw === "GMT" || raw === "UTC") return "+00:00";
  const match = /^GMT([+-])(\d{1,2})(?::(\d{2}))?$/.exec(raw);
  if (!match) return raw;
  const sign = match[1]!;
  const hh = match[2]!.padStart(2, "0");
  const mm = (match[3] ?? "00").padStart(2, "0");
  return `${sign}${hh}:${mm}`;
}

export function getLocalParts(nowSec: number, timezone: string): LocalParts {
  const date = new Date(nowSec * 1000);
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZoneName: "shortOffset",
  });

  const parts = formatter.formatToParts(date);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? "";
  const rawHour = Number.parseInt(get("hour"), 10);

  return {
    year: Number.parseInt(get("year"), 10),
    month: Number.parseInt(get("month"), 10),
    day: Number.parseInt(get("day"), 10),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number.parseInt(get("minute"), 10),
    second: Number.parseInt(get("second"), 10),
    offsetStr: normalizeOffsetLabel(get("timeZoneName")),
  };
}

export function isQuietHour(localHour: number, start: number, end: number): boolean {
  const normStart = ((start % 24) + 24) % 24;
  const normEnd = ((end % 24) + 24) % 24;
  if (normStart === normEnd) return false;
  if (normStart < normEnd) {
    return localHour >= normStart && localHour < normEnd;
  }
  // Wrap-around window, e.g. 22:00 -> 06:00
  return localHour >= normStart || localHour < normEnd;
}

export function isBucketDueAtHour(
  localHour: number,
  cadenceHours: CadenceHours,
  offsetHours: number,
): boolean {
  const shifted = localHour - offsetHours;
  return ((shifted % cadenceHours) + cadenceHours) % cadenceHours === 0;
}

export function getDueBuckets(
  nowSec: number,
  options: {
    timezone: string;
    offsetHours: number;
    quietHoursStart: number;
    quietHoursEnd: number;
    force?: boolean;
    onlyBucket?: CadenceHours;
  },
): CadenceHours[] {
  const local = getLocalParts(nowSec, options.timezone);

  if (options.onlyBucket !== undefined) {
    if (options.force) return [options.onlyBucket];
    if (local.minute !== 0) return [];
    if (isQuietHour(local.hour, options.quietHoursStart, options.quietHoursEnd)) return [];
    return isBucketDueAtHour(local.hour, options.onlyBucket, options.offsetHours)
      ? [options.onlyBucket]
      : [];
  }

  if (options.force) {
    return [...VALID_CADENCES];
  }

  if (local.minute !== 0) {
    return [];
  }

  if (isQuietHour(local.hour, options.quietHoursStart, options.quietHoursEnd)) {
    return [];
  }

  return VALID_CADENCES.filter((cadence) =>
    isBucketDueAtHour(local.hour, cadence, options.offsetHours),
  );
}

export function buildSlotKey(
  cadenceHours: CadenceHours,
  nowSec: number,
  timezone: string,
  force = false,
): string {
  const local = getLocalParts(nowSec, timezone);
  const yyyy = String(local.year).padStart(4, "0");
  const mm = String(local.month).padStart(2, "0");
  const dd = String(local.day).padStart(2, "0");
  const hh = String(local.hour).padStart(2, "0");
  if (force) {
    const min = String(local.minute).padStart(2, "0");
    return `${cadenceHours}h:${yyyy}-${mm}-${dd}T${hh}:${min}${local.offsetStr}:force-${nowSec}`;
  }
  return `${cadenceHours}h:${yyyy}-${mm}-${dd}T${hh}:00${local.offsetStr}`;
}

export function shouldRunRetentionCleanup(nowSec: number, timezone: string): boolean {
  const local = getLocalParts(nowSec, timezone);
  return local.hour === 3 && local.minute === 0;
}

export function calculateBackoffSeconds(
  consecutiveErrors: number,
  retryAfterHeader?: string | null,
  nowSec = Math.floor(Date.now() / 1000),
): number {
  const errors = Math.max(1, consecutiveErrors);
  const expBackoff = Math.min(48 * 3600, 3600 * Math.pow(2, errors - 1));
  if (!retryAfterHeader) return expBackoff;

  const trimmed = retryAfterHeader.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(48 * 3600, Math.max(expBackoff, seconds));
    }
  } else {
    const retryDateMs = Date.parse(trimmed);
    if (Number.isFinite(retryDateMs)) {
      const deltaSec = Math.ceil(retryDateMs / 1000 - nowSec);
      if (deltaSec > 0) {
        return Math.min(48 * 3600, Math.max(expBackoff, deltaSec));
      }
    }
  }

  return expBackoff;
}

export function formatLocalDate(nowSec: number, timezone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    day: "2-digit",
    month: "short",
    year: "numeric",
  }).format(new Date(nowSec * 1000));
}

export function formatLocalDateTime(nowSec: number, timezone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(nowSec * 1000));
}
