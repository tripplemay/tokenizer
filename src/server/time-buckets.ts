import { resolveTimezone, tzOffsetMs, utcToWallClock, wallClockToUtc } from "@/shared/timezone";

export { utcToWallClock, wallClockToUtc };

// Time-bucketing for the model detail page's custom from/to range picker.
//
// The picker hands us wall-clock strings in the user's timezone (the native
// <input type="datetime-local"> value, e.g. "2026-06-10T08:00"). The dashboard
// stores everything in UTC, so we convert wall-clock <-> UTC here, pick a bucket
// granularity from the span, and pre-generate the bucket keys so the daily/hourly
// aggregators can zero-fill gaps (a chart that skips empty hours is misleading).
//
// Granularity is derived from the span rather than chosen by the user, which
// keeps the bucket count bounded:
//   span <= 48h  -> hourly  (<= 48 buckets)
//   span <= 92d  -> daily   (<= 92 buckets)
//   else         -> weekly
// Keys are formatted to match the Postgres `to_char(date_trunc(...))` output the
// SQL side produces, so JS-generated keys and DB rows line up exactly.

export type Granularity = "hour" | "day" | "week";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MAX_BUCKETS = 10_000; // runaway-loop backstop; real spans stay far below
export const MAX_MODEL_RANGE_DAYS = 366;
export const DEFAULT_MODEL_RANGE_DAYS = 7;

export function clampModelRange(
  fromMs: number,
  toMs: number,
  nowMs: number,
): { fromMs: number; toMs: number; clamped: boolean } {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) {
    return {
      fromMs: nowMs - DEFAULT_MODEL_RANGE_DAYS * DAY_MS,
      toMs: nowMs,
      clamped: false,
    };
  }
  const maxSpanMs = MAX_MODEL_RANGE_DAYS * DAY_MS;
  if (toMs - fromMs > maxSpanMs) {
    return {
      fromMs: toMs - maxSpanMs,
      toMs,
      clamped: true,
    };
  }
  return { fromMs, toMs, clamped: false };
}

export function granularityForSpan(fromMs: number, toMs: number): Granularity {
  const span = Math.max(0, toMs - fromMs);
  if (span <= 48 * HOUR_MS) return "hour";
  if (span <= 92 * DAY_MS) return "day";
  return "week";
}

// Postgres date_trunc() unit + to_char() format for a granularity. The SQL query
// uses these so its bucket keys match bucketKeys() below byte-for-byte.
export function sqlBucket(granularity: Granularity): { unit: string; format: string } {
  switch (granularity) {
    case "hour":
      return { unit: "hour", format: "YYYY-MM-DD\"T\"HH24:00" };
    case "week":
      return { unit: "week", format: "YYYY-MM-DD" };
    case "day":
    default:
      return { unit: "day", format: "YYYY-MM-DD" };
  }
}

function truncateLocal(fake: Date, granularity: Granularity): Date {
  const d = new Date(fake.getTime());
  d.setUTCMinutes(0, 0, 0);
  if (granularity === "hour") return d;
  d.setUTCHours(0, 0, 0, 0);
  if (granularity === "day") return d;
  // Week: back up to Monday (Postgres date_trunc('week') is ISO, Monday-start).
  const mondayOffset = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - mondayOffset);
  return d;
}

function stepLocal(fake: Date, granularity: Granularity): void {
  if (granularity === "hour") fake.setUTCHours(fake.getUTCHours() + 1);
  else if (granularity === "day") fake.setUTCDate(fake.getUTCDate() + 1);
  else fake.setUTCDate(fake.getUTCDate() + 7);
}

function formatKey(fake: Date, granularity: Granularity): string {
  const iso = fake.toISOString();
  return granularity === "hour" ? `${iso.slice(0, 13)}:00` : iso.slice(0, 10);
}

// Ascending list of bucket keys covering half-open [fromMs, toMs) in `tz`,
// matching SQL `occurredAt >= from AND occurredAt < to`. Subtracting 1 ms
// keeps exact bucket-boundary endpoints from spawning an empty trailing bucket
// while mid-bucket endpoints still include their containing bucket.
export function bucketKeys(fromMs: number, toMs: number, granularity: Granularity, tz: string): string[] {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return [];
  const canonicalTz = resolveTimezone(tz);
  const startOffset = tzOffsetMs(canonicalTz, new Date(fromMs));
  const lastIncludedMs = toMs - 1;
  const endOffset = tzOffsetMs(canonicalTz, new Date(lastIncludedMs));
  if (!Number.isFinite(startOffset) || !Number.isFinite(endOffset)) return [];
  const startFake = new Date(fromMs + startOffset);
  const endFake = new Date(lastIncludedMs + endOffset);
  const cursor = truncateLocal(startFake, granularity);
  const keys: string[] = [];
  while (cursor.getTime() <= endFake.getTime() && keys.length < MAX_BUCKETS) {
    const key = formatKey(cursor, granularity);
    // Skip nonexistent wall-clock hours on DST spring-forward transitions so
    // JS bucket keys stay aligned with Postgres date_trunc('hour', ...).
    if (granularity !== "hour" || utcToWallClock(wallClockToUtc(key, canonicalTz), canonicalTz) === key) {
      keys.push(key);
    }
    stepLocal(cursor, granularity);
  }
  return keys;
}
