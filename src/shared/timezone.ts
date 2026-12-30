// Shared timezone normalization, UTC timestamp parsing, and DST-safe wall-clock helpers.
// Two-layer contract (BL-TIMEZONE-UNIFY-V1):
//   - Transport / storage / SQL comparisons / signing: strictly UTC.
//   - Display / daily & monthly bucketing: single authoritative display timezone
//     (auto-follows desktop IANA timezone unless user pins a manual override).

export const DEFAULT_TIMEZONE = "Asia/Shanghai";
export const TIMEZONE_MAX_LENGTH = 64;
export const TIMEZONE_COOKIE_NAME = "tokenizer_tz";
export const TIMEZONE_MODE_COOKIE_NAME = "tokenizer_tz_mode";
export const TIMEZONE_COOKIE_MAX_AGE_SECONDS = 31_536_000;

export const TIMEZONE_MODES = ["auto", "manual"] as const;
export type TimezoneMode = (typeof TIMEZONE_MODES)[number];

export const COMMON_TIMEZONES = [
  "UTC",
  "Asia/Shanghai",
  "Asia/Hong_Kong",
  "Asia/Taipei",
  "Asia/Singapore",
  "Asia/Bangkok",
  "Asia/Ho_Chi_Minh",
  "Asia/Tokyo",
  "Asia/Seoul",
  "Asia/Kolkata",
  "Asia/Dubai",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Paris",
  "Europe/Amsterdam",
  "Europe/Zurich",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "America/Toronto",
  "America/Sao_Paulo",
  "Australia/Sydney",
  "Pacific/Auckland"
] as const;

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
// Raw numeric offsets and POSIX Etc/GMT±N have inverted signs in PostgreSQL (e.g.
// AT TIME ZONE '+08:00' is evaluated as UTC-8). Reject them outright.
const DISALLOWED_OFFSET_TZ_RE = /^(?:[+-]|(?:UTC|GMT)[+-]|Etc\/GMT[+-])/i;

// Map legacy ICU / browser canonicalizations rejected by PostgreSQL AT TIME ZONE
// to their modern canonical IANA identifiers.
const LEGACY_TIMEZONE_ALIASES: Readonly<Record<string, string>> = {
  "Asia/Calcutta": "Asia/Kolkata",
  "Asia/Saigon": "Asia/Ho_Chi_Minh",
  "Asia/Rangoon": "Asia/Yangon",
  "Asia/Katmandu": "Asia/Kathmandu",
  "Asia/Ujung_Pandang": "Asia/Makassar",
  "Asia/Thimbu": "Asia/Thimphu",
  "Asia/Dacca": "Asia/Dhaka",
  "Asia/Chongqing": "Asia/Shanghai",
  "Asia/Chungking": "Asia/Shanghai",
  "Asia/Harbin": "Asia/Shanghai",
  "Asia/Kashgar": "Asia/Shanghai",
  "Asia/Macao": "Asia/Macau",
  "Asia/Ashkhabad": "Asia/Ashgabat",
  "Asia/Ulan_Bator": "Asia/Ulaanbaatar",
  "Europe/Kiev": "Europe/Kyiv",
  "Europe/Uzhgorod": "Europe/Kyiv",
  "Europe/Zaporozhye": "Europe/Kyiv",
  "America/Buenos_Aires": "America/Argentina/Buenos_Aires",
  "America/Catamarca": "America/Argentina/Catamarca",
  "America/Cordoba": "America/Argentina/Cordoba",
  "America/Jujuy": "America/Argentina/Jujuy",
  "America/Mendoza": "America/Argentina/Mendoza",
  "America/Indianapolis": "America/Indiana/Indianapolis",
  "America/Louisville": "America/Kentucky/Louisville",
  "America/Godthab": "America/Nuuk",
  "Pacific/Truk": "Pacific/Chuuk",
  "Pacific/Ponape": "Pacific/Pohnpei",
  "Pacific/Enderbury": "Pacific/Kanton",
  "Atlantic/Faeroe": "Atlantic/Faroe",
  "US/Eastern": "America/New_York",
  "US/Central": "America/Chicago",
  "US/Mountain": "America/Denver",
  "US/Pacific": "America/Los_Angeles",
  "US/Alaska": "America/Anchorage",
  "US/Hawaii": "Pacific/Honolulu",
  "Etc/UTC": "UTC",
  "Etc/UCT": "UTC",
  "Etc/GMT": "UTC",
  "Etc/GMT0": "UTC",
  "GMT": "UTC",
  "GMT0": "UTC",
  "UCT": "UTC",
  "Z": "UTC"
};

const LEGACY_TIMEZONE_ALIASES_LOWER: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(LEGACY_TIMEZONE_ALIASES).map(([alias, canonical]) => [alias.toLowerCase(), canonical])
);

const STRICT_UTC_ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;
const EXPLICIT_OFFSET_ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?([Zz]|([+-])(\d{2}):(\d{2}))$/;

const MAX_DATE_MS = 8_640_000_000_000_000;

export function isTimezoneMode(value: unknown): value is TimezoneMode {
  return value === "auto" || value === "manual";
}

export function normalizeTimezoneMode(value: unknown): TimezoneMode {
  return value === "manual" ? "manual" : "auto";
}

/**
 * Canonicalize and validate an IANA timezone name for both Intl and PostgreSQL
 * `AT TIME ZONE`. Rejects raw offsets (`+08:00`, `UTC+8`, `Etc/GMT+8`), empty or
 * overlong strings, and control characters. Maps legacy ICU names (e.g.
 * `Asia/Calcutta` -> `Asia/Kolkata`) to canonical IANA identifiers.
 */
export function normalizeIanaTimezone(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (CONTROL_CHAR_RE.test(value)) return null;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > TIMEZONE_MAX_LENGTH ||
    DISALLOWED_OFFSET_TZ_RE.test(trimmed)
  ) {
    return null;
  }
  const canonical = LEGACY_TIMEZONE_ALIASES_LOWER[trimmed.toLowerCase()] ?? trimmed;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: canonical });
    return canonical;
  } catch {
    return null;
  }
}

export function isValidIanaTimezone(tz: unknown): tz is string {
  return normalizeIanaTimezone(tz) !== null;
}

export function resolveTimezone(userTz: string | null | undefined): string {
  return normalizeIanaTimezone(userTz) ?? DEFAULT_TIMEZONE;
}

export function detectDesktopTimezone(): string | null {
  try {
    const raw = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return normalizeIanaTimezone(raw);
  } catch {
    return null;
  }
}

export function buildTimezoneCookieHeader(tz: string, mode: TimezoneMode): string[] {
  const canonical = normalizeIanaTimezone(tz) ?? DEFAULT_TIMEZONE;
  const attrs = `Path=/; Max-Age=${TIMEZONE_COOKIE_MAX_AGE_SECONDS}; SameSite=Lax`;
  return [
    `${TIMEZONE_COOKIE_NAME}=${encodeURIComponent(canonical)}; ${attrs}`,
    `${TIMEZONE_MODE_COOKIE_NAME}=${mode}; ${attrs}`
  ];
}

export function getTimezoneList(extra?: readonly (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: string | null | undefined) => {
    const norm = normalizeIanaTimezone(raw);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    out.push(norm);
  };
  for (const tz of COMMON_TIMEZONES) push(tz);
  if (extra) {
    for (const tz of extra) push(tz);
  }
  const supportedFn = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
  if (typeof supportedFn === "function") {
    try {
      for (const tz of supportedFn("timeZone")) {
        push(tz);
      }
    } catch {
      // Fallback to COMMON_TIMEZONES only.
    }
  }
  return out;
}

// Offset (ms) such that `instant.getTime() + offset` is a "fake-UTC" Date whose
// UTC fields equal the wall-clock time in `tz` at that instant. Computed via Intl
// so DST rules are respected accurately.
export function tzOffsetMs(tz: string, instant: Date): number {
  const ms = instant.getTime();
  if (!Number.isFinite(ms)) return Number.NaN;
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  });
  const f: Record<string, number> = {};
  for (const part of dtf.formatToParts(instant)) {
    if (part.type !== "literal") f[part.type] = Number(part.value);
  }
  const hour = f.hour === 24 ? 0 : f.hour;
  const asUtc = Date.UTC(f.year, f.month - 1, f.day, hour, f.minute, f.second);
  // Truncate sub-second milliseconds so the returned offset stays an exact integer second.
  const instantWholeSecondMs = Math.floor(ms / 1000) * 1000;
  return asUtc - instantWholeSecondMs;
}

export function formatUtcOffsetLabel(tz: string, instant: Date = new Date()): string {
  const canonical = normalizeIanaTimezone(tz) ?? "UTC";
  if (canonical === "UTC") return "UTC";
  const offset = tzOffsetMs(canonical, instant);
  if (!Number.isFinite(offset) || offset === 0) return "UTC";
  const sign = offset > 0 ? "+" : "-";
  const totalMinutes = Math.round(Math.abs(offset) / 60_000);
  const hours = String(Math.floor(totalMinutes / 60)).padStart(2, "0");
  const minutes = String(totalMinutes % 60).padStart(2, "0");
  return `UTC${sign}${hours}:${minutes}`;
}

function buildValidatedUtcDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  fraction: string
): Date | null {
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthDays = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > monthDays[month - 1] ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }
  const ms = Number((fraction + "000").slice(0, 3));
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, ms);
  return Number.isFinite(date.getTime()) ? date : null;
}

/**
 * Strictly parse an ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:mm:ss(.fractional)?Z`)
 * while rejecting calendar rollover such as `2026-02-31T00:00:00Z`.
 */
export function parseStrictUtcTimestamp(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const match = STRICT_UTC_ISO_RE.exec(value);
  if (!match) return null;
  return buildValidatedUtcDate(
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
    match[7] ?? ""
  );
}

/**
 * Parse an ISO-8601 timestamp carrying an explicit timezone designator
 * (`Z`, `z`, or `±HH:MM`). Rejects naive timezone-less strings, prose dates,
 * and calendar rollover (`2026-02-31`).
 */
export function parseExplicitOffsetTimestamp(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const match = EXPLICIT_OFFSET_ISO_RE.exec(trimmed);
  if (!match) return null;
  const base = buildValidatedUtcDate(
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
    match[7] ?? ""
  );
  if (!base) return null;
  const sign = match[9];
  if (!sign) return base;
  const offHours = Number(match[10]);
  const offMinutes = Number(match[11]);
  if (offHours > 14 || offMinutes > 59 || (offHours === 14 && offMinutes > 0)) {
    return null;
  }
  const offsetMs = (offHours * 60 + offMinutes) * 60_000;
  const adjustedMs = base.getTime() + (sign === "+" ? -offsetMs : offsetMs);
  if (!Number.isFinite(adjustedMs) || Math.abs(adjustedMs) > MAX_DATE_MS) return null;
  return new Date(adjustedMs);
}

/**
 * Normalize an explicit-offset ISO-8601 string or Date into canonical UTC ISO
 * (`YYYY-MM-DDTHH:mm:ss.sssZ`), returning null if missing, naive, or invalid.
 */
export function normalizeToUtcIso(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  const parsed = parseExplicitOffsetTimestamp(value);
  return parsed ? parsed.toISOString() : null;
}

const NAIVE_WALL_CLOCK_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/;
const EXPLICIT_OFFSET_SHORT_RE =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})([Zz]|[+-]\d{2}:\d{2})$/;

/**
 * Interpret a wall-clock string (`YYYY-MM-DDTHH:MM` or `YYYY-MM-DDTHH:MM:SS`)
 * in `tz` and return the corresponding UTC instant. Explicit-offset ISO inputs
 * (already ending in `Z`/`z` or `±HH:MM`, with or without `:SS`) are parsed
 * directly without double-appending `Z`. Rejects calendar rollover (e.g.
 * `2026-02-31T00:00`) and guards out-of-range intermediates to return Invalid Date.
 */
export function wallClockToUtc(wallClock: string, tz: string): Date {
  const trimmed = wallClock.trim();
  if (!trimmed) return new Date(NaN);
  if (/[Zz]$|[+-]\d{2}:\d{2}$/.test(trimmed)) {
    const shortMatch = EXPLICIT_OFFSET_SHORT_RE.exec(trimmed);
    const candidate = shortMatch ? `${shortMatch[1]}:00${shortMatch[2]}` : trimmed;
    const explicit = parseExplicitOffsetTimestamp(candidate);
    return explicit ?? new Date(NaN);
  }
  const naiveMatch = NAIVE_WALL_CLOCK_RE.exec(trimmed);
  if (!naiveMatch) return new Date(NaN);
  const guess = buildValidatedUtcDate(
    Number(naiveMatch[1]),
    Number(naiveMatch[2]),
    Number(naiveMatch[3]),
    Number(naiveMatch[4]),
    Number(naiveMatch[5]),
    Number(naiveMatch[6] ?? "0"),
    naiveMatch[7] ?? ""
  );
  if (!guess) return new Date(NaN);
  const canonicalTz = normalizeIanaTimezone(tz) ?? DEFAULT_TIMEZONE;
  try {
    const firstOffset = tzOffsetMs(canonicalTz, guess);
    if (!Number.isFinite(firstOffset)) return new Date(NaN);
    const firstMs = guess.getTime() - firstOffset;
    if (!Number.isFinite(firstMs) || Math.abs(firstMs) > MAX_DATE_MS) return new Date(NaN);
    const secondOffset = tzOffsetMs(canonicalTz, new Date(firstMs));
    if (!Number.isFinite(secondOffset)) return new Date(NaN);
    const finalMs = guess.getTime() - secondOffset;
    if (!Number.isFinite(finalMs) || Math.abs(finalMs) > MAX_DATE_MS) return new Date(NaN);
    return new Date(finalMs);
  } catch {
    return new Date(NaN);
  }
}

/** Format a UTC instant as `YYYY-MM-DDTHH:MM` wall-clock string in `tz`. */
export function utcToWallClock(instant: Date, tz: string): string {
  const ms = instant.getTime();
  if (!Number.isFinite(ms)) return "";
  const canonicalTz = normalizeIanaTimezone(tz) ?? DEFAULT_TIMEZONE;
  const offset = tzOffsetMs(canonicalTz, instant);
  if (!Number.isFinite(offset)) return "";
  const fake = new Date(ms + offset);
  return fake.toISOString().slice(0, 16);
}
