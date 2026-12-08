import type { QuotaLatestProvider, QuotaLatestWindow } from "@/server/quota";

export const QUOTA_FRESHNESS_MS = 15 * 60 * 1000;

const WINDOW_UNITS = [
  ["week", 604800], ["day", 86400], ["hour", 3600], ["minute", 60], ["second", 1]
] as const;

export function getQuotaWindowDuration(rawJson: unknown): { unit: typeof WINDOW_UNITS[number][0]; value: number } | null {
  if (rawJson == null || typeof rawJson !== "object" || Array.isArray(rawJson)) return null;
  const raw = rawJson as Record<string, unknown>;
  const validSeconds = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0;
  const legacySeconds = typeof raw.window_minutes === "number" ? raw.window_minutes * 60 : null;
  const seconds = validSeconds(raw.limit_window_seconds) ? raw.limit_window_seconds : legacySeconds;
  if (!validSeconds(seconds)) return null;
  // Keep exact periods: 90 minutes must not be rounded to one or two hours.
  for (const [unit, size] of WINDOW_UNITS) {
    if (seconds % size === 0) return { unit, value: seconds / size };
  }
  return null;
}

export function parseQuotaTimestamp(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)) {
    return null;
  }
  const timestamp = Date.parse(value);
  const calendarDay = new Date(`${value.slice(0, 10)}T00:00:00.000Z`);
  if (!Number.isFinite(timestamp) || !Number.isFinite(calendarDay.getTime()) || !calendarDay.toISOString().startsWith(value.slice(0, 10))) {
    return null;
  }
  return timestamp;
}

export function orderQuotaAccounts(accounts: QuotaLatestProvider[], now: number): QuotaLatestProvider[] {
  const reportedAt = (account: QuotaLatestProvider) => {
    const timestamp = parseQuotaTimestamp(account.capturedAt);
    return timestamp != null && timestamp <= now ? timestamp : -Infinity;
  };
  return [...accounts].sort((a, b) => {
    const aTime = reportedAt(a);
    const bTime = reportedAt(b);
    if (aTime !== bTime) return aTime > bTime ? -1 : 1;
    return a.accountKey < b.accountKey ? -1 : a.accountKey > b.accountKey ? 1 : 0;
  });
}

export function getQuotaFreshness(
  window: { capturedAt?: unknown; resetsAt?: unknown },
  now: number
) {
  const reportedAt = parseQuotaTimestamp(window.capturedAt);
  const capturedAt = reportedAt != null && reportedAt <= now ? reportedAt : null;
  const resetsAt = parseQuotaTimestamp(window.resetsAt);
  const pendingRefresh = capturedAt == null || now - capturedAt > QUOTA_FRESHNESS_MS ||
    (window.resetsAt != null && (resetsAt == null || resetsAt <= now));
  return { capturedAt, resetsAt, pendingRefresh };
}

export function getQuotaRemaining(utilization: unknown, pendingRefresh: boolean): number | null {
  if (pendingRefresh || typeof utilization !== "number" || !Number.isFinite(utilization) || utilization < 0 || utilization > 1) {
    return null;
  }
  return 100 - Math.round(utilization * 100);
}

export function formatQuotaTimestamp(timestamp: number, locale: string, timeZone: string): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short"
  }).format(timestamp);
}

export type QuotaProviderId = "codex-chatgpt" | "antigravity" | "grok-build" | "cursor" | "kimi-code";
export type QuotaSummaryTone = "healthy" | "warning" | "danger" | "pending" | "unknown";
export type AntigravityBucketKey = "gemini" | "thirdParty";

export type QuotaSummaryBucket = {
  key: AntigravityBucketKey;
  remaining: number | null;
  tone: QuotaSummaryTone;
  isPrimary: boolean;
};

export type ProviderQuotaSummary = {
  provider: QuotaProviderId;
  remaining: number | null;
  tone: QuotaSummaryTone;
  accountCount: number;
  buckets?: QuotaSummaryBucket[];
};

const PROVIDER_RATE_WINDOW_KEYS: Record<QuotaProviderId, ReadonlySet<string> | null> = {
  "codex-chatgpt": new Set([
    "rate_limit_primary",
    "rate_limit_secondary",
    "code_review_rate_limit_primary",
    "code_review_rate_limit_secondary"
  ]),
  antigravity: null,
  "grok-build": new Set(["credits_pool", "on_demand"]),
  cursor: new Set(["plan_included", "plan_auto", "plan_api", "on_demand"]),
  "kimi-code": new Set(["limit_5h", "limit_7d", "limit_month_total", "limit_month_code"])
};

function toneForRemaining(remaining: number): QuotaSummaryTone {
  return remaining <= 10 ? "danger" : remaining <= 30 ? "warning" : "healthy";
}

function summarizeWindowGroup(
  windows: QuotaLatestWindow[],
  fallbackCapturedAt: string,
  now: number
): { remaining: number | null; tone: QuotaSummaryTone } {
  if (windows.length === 0) {
    const { pendingRefresh } = getQuotaFreshness({ capturedAt: fallbackCapturedAt }, now);
    return {
      remaining: null,
      tone: pendingRefresh ? "pending" : "unknown"
    };
  }

  const freshRemainings: number[] = [];
  let sawPending = false;
  for (const w of windows) {
    const { pendingRefresh } = getQuotaFreshness(w, now);
    if (pendingRefresh) sawPending = true;
    const rem = getQuotaRemaining(w.utilization, pendingRefresh);
    if (rem != null) freshRemainings.push(rem);
  }

  if (freshRemainings.length > 0) {
    const remaining = Math.min(...freshRemainings);
    return { remaining, tone: toneForRemaining(remaining) };
  }

  return {
    remaining: null,
    tone: sawPending ? "pending" : "unknown"
  };
}

function classifyAntigravityWindow(window: QuotaLatestWindow): AntigravityBucketKey | null {
  const raw = window.rawJson as { group?: unknown } | null;
  const group = typeof raw?.group === "string" ? raw.group.trim().toLowerCase() : "";
  if (group) {
    if (group.includes("gemini")) return "gemini";
    if (group.includes("claude") || group.includes("gpt") || group.includes("3p") || group.includes("third")) {
      return "thirdParty";
    }
  }
  const key = window.windowKey.trim().toLowerCase();
  if (key.startsWith("gemini")) return "gemini";
  if (key.startsWith("3p")) return "thirdParty";
  return null;
}

/**
 * Summarize the primary account's bottleneck (minimum fresh) remaining quota
 * percentage for compact summary bars without leaking stale or invalid values.
 * Splits Antigravity into primary Gemini vs external Claude/GPT pools so
 * external quota spend does not mask primary Gemini availability.
 */
export function summarizeProviderQuota(
  provider: QuotaProviderId,
  accounts: QuotaLatestProvider[],
  now: number
): ProviderQuotaSummary {
  const primary = accounts[0];
  if (!primary) {
    return { provider, remaining: null, tone: "unknown", accountCount: 0 };
  }

  if (provider === "antigravity") {
    const geminiWindows: QuotaLatestWindow[] = [];
    const thirdPartyWindows: QuotaLatestWindow[] = [];
    for (const w of primary.windows) {
      const cls = classifyAntigravityWindow(w);
      if (cls === "gemini") geminiWindows.push(w);
      else if (cls === "thirdParty") thirdPartyWindows.push(w);
    }

    if (geminiWindows.length > 0 && thirdPartyWindows.length > 0) {
      const gemini: QuotaSummaryBucket = {
        key: "gemini",
        ...summarizeWindowGroup(geminiWindows, primary.capturedAt, now),
        isPrimary: true
      };
      const thirdParty: QuotaSummaryBucket = {
        key: "thirdParty",
        ...summarizeWindowGroup(thirdPartyWindows, primary.capturedAt, now),
        isPrimary: false
      };
      if (gemini.remaining == null && thirdParty.remaining == null) {
        return {
          provider,
          remaining: null,
          tone: gemini.tone === "pending" || thirdParty.tone === "pending" ? "pending" : "unknown",
          accountCount: accounts.length
        };
      }
      return {
        provider,
        remaining: gemini.remaining,
        tone: gemini.tone,
        accountCount: accounts.length,
        buckets: [gemini, thirdParty]
      };
    }

    if (geminiWindows.length > 0) {
      return {
        provider,
        ...summarizeWindowGroup(geminiWindows, primary.capturedAt, now),
        accountCount: accounts.length
      };
    }

    if (thirdPartyWindows.length > 0) {
      const thirdParty: QuotaSummaryBucket = {
        key: "thirdParty",
        ...summarizeWindowGroup(thirdPartyWindows, primary.capturedAt, now),
        isPrimary: false
      };
      if (thirdParty.remaining != null) {
        return {
          provider,
          remaining: thirdParty.remaining,
          tone: thirdParty.tone,
          accountCount: accounts.length,
          buckets: [thirdParty]
        };
      }
      return {
        provider,
        remaining: null,
        tone: thirdParty.tone,
        accountCount: accounts.length
      };
    }
  }

  const allowedKeys = PROVIDER_RATE_WINDOW_KEYS[provider];
  const rateWindows = allowedKeys
    ? primary.windows.filter((w) => allowedKeys.has(w.windowKey))
    : primary.windows;

  return {
    provider,
    ...summarizeWindowGroup(rateWindows, primary.capturedAt, now),
    accountCount: accounts.length
  };
}
