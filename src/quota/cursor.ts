import Database from "better-sqlite3";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { agentFetch } from "@/cli/fetch";
import type { QuotaProvider, QuotaProviderResult, QuotaSnapshotInput } from "./types";

const CURSOR_USAGE_URL = "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage";
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_ACCOUNT_KEY_LENGTH = 128;

export type CursorAuth = {
  accessToken: string;
  accountKey: string;
  planHint?: string;
};

export type CursorProviderDeps = {
  homeDir?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
  readText?: (path: string) => string;
  fetchImpl?: typeof fetch;
};

function cleanString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNum(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function sanitizeMessage(message: string, token: string): string {
  return token ? message.split(token).join("[REDACTED]") : message;
}

function normalizeCursorTimestamp(value: unknown): string | undefined {
  const num = readNum(value);
  if (num != null && num > 0) {
    const ms = num < 1e12 ? num * 1000 : num;
    return ms > 0 ? new Date(ms).toISOString() : undefined;
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return new Date(parsed).toISOString();
}

function computeWindowSeconds(start: unknown, end: unknown): number | undefined {
  const sIso = normalizeCursorTimestamp(start);
  const eIso = normalizeCursorTimestamp(end);
  if (!sIso || !eIso) return undefined;
  const diffSeconds = Math.round((Date.parse(eIso) - Date.parse(sIso)) / 1000);
  if (!Number.isSafeInteger(diffSeconds) || diffSeconds <= 0 || diffSeconds % 3600 !== 0) return undefined;
  return diffSeconds;
}

function candidateAuthPaths(
  homeDir: string,
  env?: Record<string, string | undefined>
): string[] {
  const xdgConfig = env?.XDG_CONFIG_HOME?.trim() || join(homeDir, ".config");
  const appData = env?.APPDATA?.trim() || join(homeDir, "AppData", "Roaming");
  return [
    env?.CURSOR_AUTH_FILE?.trim(),
    join(homeDir, ".cursor", "auth.json"),
    join(xdgConfig, "cursor", "auth.json"),
    join(appData, "Cursor", "auth.json"),
  ].filter((p): p is string => Boolean(p));
}

function candidateStateDbPaths(
  homeDir: string,
  env?: Record<string, string | undefined>,
  plat: NodeJS.Platform = process.platform
): string[] {
  const xdgConfig = env?.XDG_CONFIG_HOME?.trim() || join(homeDir, ".config");
  const appData = env?.APPDATA?.trim() || join(homeDir, "AppData", "Roaming");
  if (plat === "darwin") {
    return [join(homeDir, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb")];
  }
  if (plat === "win32") {
    return [join(appData, "Cursor", "User", "globalStorage", "state.vscdb")];
  }
  return [join(xdgConfig, "Cursor", "User", "globalStorage", "state.vscdb")];
}

// Read-only credential lookup across file auth.json and Cursor IDE state.vscdb.
// Never invokes OS Keychain / security CLI and never touches refresh_token.
export function readCursorAuth(deps?: {
  homeDir?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
  readText?: (path: string) => string;
}): CursorAuth | null {
  const homeDir = deps?.homeDir ?? homedir();
  const exists = deps?.exists ?? existsSync;
  const readText = deps?.readText ?? ((p: string) => readFileSync(p, "utf8"));

  for (const file of candidateAuthPaths(homeDir, deps?.env)) {
    if (!exists(file)) continue;
    try {
      const parsed = JSON.parse(readText(file)) as unknown;
      if (!isPlainObject(parsed)) continue;
      const accessToken = cleanString(parsed.accessToken) ?? cleanString(parsed.access_token);
      if (!accessToken) continue;
      const accountKey = (
        cleanString(parsed.email) ??
        cleanString(parsed.userId) ??
        cleanString(parsed.user_id) ??
        "default"
      ).slice(0, MAX_ACCOUNT_KEY_LENGTH);
      const planHint = cleanString(parsed.plan) ?? cleanString(parsed.subscriptionTier) ?? undefined;
      return { accessToken, accountKey, ...(planHint ? { planHint } : {}) };
    } catch {
      // Try next file candidate.
    }
  }

  for (const dbPath of candidateStateDbPaths(homeDir, deps?.env, deps?.platform)) {
    if (!exists(dbPath)) continue;
    let db: Database.Database | null = null;
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true });
      const table = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?")
        .get("table", "ItemTable");
      if (!table) continue;
      const rows = db
        .prepare(
          "SELECT key, value FROM ItemTable WHERE key IN ('cursorAuth/accessToken', 'cursorAuth/cachedEmail', 'cursorAuth/stripeMembershipType')"
        )
        .all() as Array<{ key?: unknown; value?: unknown }>;
      const kv = new Map<string, string>();
      for (const row of rows) {
        const k = cleanString(row.key);
        const v = cleanString(row.value);
        if (k && v) kv.set(k, v);
      }
      const accessToken = kv.get("cursorAuth/accessToken");
      if (!accessToken) continue;
      const accountKey = (kv.get("cursorAuth/cachedEmail") ?? "default").slice(0, MAX_ACCOUNT_KEY_LENGTH);
      const planHint = kv.get("cursorAuth/stripeMembershipType");
      return { accessToken, accountKey, ...(planHint ? { planHint } : {}) };
    } catch {
      // Locked or corrupted state.vscdb — fail quietly without blocking other providers.
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  return null;
}

export function mapCursorUsageToSnapshots(
  payload: unknown,
  accountKey: string,
  planHint?: string
): QuotaSnapshotInput[] {
  if (!isPlainObject(payload)) return [];
  const data = payload as Record<string, unknown>;
  const rows: QuotaSnapshotInput[] = [];

  const planName =
    cleanString(data.planName) ??
    cleanString(data.plan_name) ??
    cleanString(planHint);
  if (planName) {
    rows.push({
      provider: "cursor",
      accountKey,
      windowKey: "plan",
      unit: "label",
      rawJson: { label: planName },
    });
  }

  const cycleStart = data.billingCycleStart ?? data.billing_cycle_start;
  const cycleEnd = data.billingCycleEnd ?? data.billing_cycle_end;
  const resetsAt = normalizeCursorTimestamp(cycleEnd);
  const limitWindowSeconds = computeWindowSeconds(cycleStart, cycleEnd);

  const planUsage = isPlainObject(data.planUsage)
    ? data.planUsage
    : isPlainObject(data.plan_usage)
      ? data.plan_usage
      : null;

  const pctToUtil = (pct: number | null, used: number | null, limit: number | null): number | undefined => {
    if (pct != null && pct >= 0) {
      return Number(Math.min(1, Math.max(0, pct / 100)).toFixed(6));
    }
    if (used != null && used >= 0 && limit != null && limit > 0) {
      return Number(Math.min(1, Math.max(0, used / limit)).toFixed(6));
    }
    return undefined;
  };

  if (planUsage) {
    const includedSpend = readNum(planUsage.includedSpend ?? planUsage.included_spend);
    const totalLimit = readNum(planUsage.limit);
    const totalPct = readNum(planUsage.totalPercentUsed ?? planUsage.total_percent_used);
    const totalUtil = pctToUtil(totalPct, includedSpend, totalLimit);
    if (totalUtil !== undefined) {
      rows.push({
        provider: "cursor",
        accountKey,
        windowKey: "plan_included",
        utilization: totalUtil,
        ...(includedSpend != null && includedSpend >= 0 ? { usedRaw: includedSpend } : {}),
        ...(totalLimit != null && totalLimit > 0 ? { limitRaw: totalLimit } : {}),
        unit: "percent",
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        ...(limitWindowSeconds !== undefined ? { rawJson: { limit_window_seconds: limitWindowSeconds } } : {}),
      });
    }

    const autoSpend = readNum(planUsage.autoSpend ?? planUsage.auto_spend);
    const autoLimit = readNum(planUsage.autoLimit ?? planUsage.auto_limit);
    const autoPct = readNum(planUsage.autoPercentUsed ?? planUsage.auto_percent_used);
    const autoUtil = pctToUtil(autoPct, autoSpend, autoLimit);
    if (autoUtil !== undefined) {
      rows.push({
        provider: "cursor",
        accountKey,
        windowKey: "plan_auto",
        utilization: autoUtil,
        ...(autoSpend != null && autoSpend >= 0 ? { usedRaw: autoSpend } : {}),
        ...(autoLimit != null && autoLimit > 0 ? { limitRaw: autoLimit } : {}),
        unit: "percent",
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        ...(limitWindowSeconds !== undefined ? { rawJson: { limit_window_seconds: limitWindowSeconds } } : {}),
      });
    }

    const apiSpend = readNum(planUsage.apiSpend ?? planUsage.api_spend);
    const apiLimit = readNum(planUsage.apiLimit ?? planUsage.api_limit);
    const apiPct = readNum(planUsage.apiPercentUsed ?? planUsage.api_percent_used);
    const apiUtil = pctToUtil(apiPct, apiSpend, apiLimit);
    if (apiUtil !== undefined) {
      rows.push({
        provider: "cursor",
        accountKey,
        windowKey: "plan_api",
        utilization: apiUtil,
        ...(apiSpend != null && apiSpend >= 0 ? { usedRaw: apiSpend } : {}),
        ...(apiLimit != null && apiLimit > 0 ? { limitRaw: apiLimit } : {}),
        unit: "percent",
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        ...(limitWindowSeconds !== undefined ? { rawJson: { limit_window_seconds: limitWindowSeconds } } : {}),
      });
    }
  }

  const spendLimit = isPlainObject(data.spendLimitUsage)
    ? data.spendLimitUsage
    : isPlainObject(data.spend_limit_usage)
      ? data.spend_limit_usage
      : null;
  if (spendLimit) {
    const usedCents = readNum(spendLimit.individualUsed ?? spendLimit.individual_used);
    const remainingCents = readNum(spendLimit.individualRemaining ?? spendLimit.individual_remaining);
    if (usedCents != null && usedCents >= 0 && remainingCents != null && remainingCents >= 0) {
      const limitCents = usedCents + remainingCents;
      if (limitCents > 0) {
        const util = Number(Math.min(1, Math.max(0, usedCents / limitCents)).toFixed(6));
        const limitType = cleanString(spendLimit.limitType ?? spendLimit.limit_type);
        rows.push({
          provider: "cursor",
          accountKey,
          windowKey: "on_demand",
          utilization: util,
          usedRaw: usedCents,
          limitRaw: limitCents,
          unit: "usd_cents",
          ...(resetsAt !== undefined ? { resetsAt } : {}),
          rawJson: {
            ...(limitType ? { limitType } : {}),
            usedCents,
            remainingCents,
            limitCents,
            ...(limitWindowSeconds !== undefined ? { limit_window_seconds: limitWindowSeconds } : {}),
          },
        });
      }
    }
  }

  return rows;
}

export function createCursorProvider(deps?: CursorProviderDeps): QuotaProvider {
  const fetchFn = deps?.fetchImpl ?? agentFetch;
  const getAuth = () =>
    readCursorAuth({
      homeDir: deps?.homeDir,
      env: deps?.env,
      platform: deps?.platform,
      exists: deps?.exists,
      readText: deps?.readText,
    });

  return {
    id: "cursor",

    async isConfigured() {
      return getAuth() !== null;
    },

    async fetch(): Promise<QuotaProviderResult> {
      const auth = getAuth();
      if (!auth) {
        return {
          snapshots: [],
          accountKey: null,
          error: { code: "no_auth", message: "Cursor auth.json / state.vscdb credential not found" },
        };
      }

      try {
        const response = await fetchFn(CURSOR_USAGE_URL, {
          method: "POST",
          headers: {
            authorization: `Bearer ${auth.accessToken}`,
            "content-type": "application/json",
            "connect-protocol-version": "1",
            "user-agent": `tokenizer-cli/${process.env.TOKENIZER_VERSION ?? "dev"}`,
          },
          body: "{}",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!response.ok) {
          const text = await response.text().catch(() => "");
          return {
            snapshots: [],
            accountKey: auth.accountKey,
            error: { code: response.status, message: sanitizeMessage(text.slice(0, 300), auth.accessToken) },
          };
        }
        const data = (await response.json()) as unknown;
        const snapshots = mapCursorUsageToSnapshots(data, auth.accountKey, auth.planHint);
        if (snapshots.length === 0) {
          const msg =
            isPlainObject(data) && typeof data.displayMessage === "string" && data.displayMessage.trim()
              ? data.displayMessage.trim()
              : "Cursor usage response contained no active plan usage windows";
          return {
            snapshots: [],
            accountKey: auth.accountKey,
            error: { code: "unavailable", message: msg },
          };
        }
        return { snapshots, accountKey: auth.accountKey };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          snapshots: [],
          accountKey: auth.accountKey,
          error: { code: "fetch_error", message: sanitizeMessage(msg, auth.accessToken) },
        };
      }
    },
  };
}

export const cursorProvider: QuotaProvider = createCursorProvider();
