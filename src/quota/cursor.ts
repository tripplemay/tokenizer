import Database from "better-sqlite3";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { agentFetch } from "@/cli/fetch";
import { resolveGrokHome } from "@/parsers/grok-build";
import type { QuotaProvider, QuotaProviderResult, QuotaSnapshotInput } from "./types";

const CURSOR_USAGE_URL = "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage";
const CURSOR_PLAN_INFO_URL = "https://api2.cursor.sh/aiserver.v1.DashboardService/GetPlanInfo";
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
  nowMs?: number;
  exists?: (path: string) => boolean;
  readText?: (path: string) => string;
  fetchImpl?: typeof fetch;
};

type CursorPlanMeta = {
  isMerged?: boolean;
};

type JwtMeta = {
  expMs: number | null;
  sub: string | null;
};

function decodeJwtMeta(token: string): JwtMeta {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return { expMs: null, sub: null };
  try {
    const padded = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (padded.length % 4)) % 4;
    const payload = JSON.parse(Buffer.from(padded + "=".repeat(padLen), "base64").toString("utf8")) as unknown;
    if (!isPlainObject(payload)) return { expMs: null, sub: null };
    const expSec = readNum(payload.exp);
    return {
      expMs: expSec != null && expSec > 0 ? expSec * 1000 : null,
      sub: cleanString(payload.sub),
    };
  } catch {
    return { expMs: null, sub: null };
  }
}

function isTokenExpired(token: string, nowMs: number, explicitExpiresAt?: string | null): boolean {
  if (explicitExpiresAt) {
    const ms = Date.parse(explicitExpiresAt);
    if (Number.isFinite(ms) && ms > 0) {
      return ms <= nowMs;
    }
  }
  const { expMs } = decodeJwtMeta(token);
  return expMs != null && expMs <= nowMs;
}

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

// Read-only credential lookup across file auth.json, Cursor IDE state.vscdb,
// and $GROK_HOME/auth.json (cursor::session OIDC fallback for unified agent-host).
// Never invokes OS Keychain / security CLI and never touches refresh_token.
export function readCursorAuth(deps?: {
  homeDir?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  nowMs?: number;
  exists?: (path: string) => boolean;
  readText?: (path: string) => string;
}): CursorAuth | null {
  const homeDir = deps?.homeDir ?? homedir();
  const nowMs = deps?.nowMs ?? Date.now();
  const exists = deps?.exists ?? existsSync;
  const readText = deps?.readText ?? ((p: string) => readFileSync(p, "utf8"));
  const fallbackState: { entry: (CursorAuth & { sub: string | null }) | null } = { entry: null };

  const considerCandidate = (candidate: CursorAuth, explicitExpiresAt?: string | null): CursorAuth | null => {
    if (!isTokenExpired(candidate.accessToken, nowMs, explicitExpiresAt)) {
      return candidate;
    }
    if (!fallbackState.entry) {
      fallbackState.entry = { ...candidate, sub: decodeJwtMeta(candidate.accessToken).sub };
    }
    return null;
  };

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
      const selected = considerCandidate({ accessToken, accountKey, ...(planHint ? { planHint } : {}) });
      if (selected) return selected;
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
      const selected = considerCandidate({ accessToken, accountKey, ...(planHint ? { planHint } : {}) });
      if (selected) return selected;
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

  // Fallback: $GROK_HOME/auth.json cursor::session written by unified agent-host.
  // Reuses an earlier expired candidate's accountKey when JWT sub matches so
  // switching from ~/.cursor/auth.json does not split an existing card.
  const grokAuthPath = join(resolveGrokHome(homeDir, deps?.env), "auth.json");
  if (exists(grokAuthPath)) {
    try {
      const parsed = JSON.parse(readText(grokAuthPath)) as unknown;
      if (isPlainObject(parsed)) {
        const entry = isPlainObject(parsed["cursor::session"]) ? parsed["cursor::session"] : null;
        if (entry) {
          const accessToken = cleanString(entry.key) ?? cleanString(entry.access_token);
          const mode = cleanString(entry.auth_mode)?.toLowerCase();
          const issuer = cleanString(entry.oidc_issuer)?.toLowerCase();
          const isCursorOidc =
            Boolean(accessToken) &&
            !accessToken!.startsWith("xai-") &&
            mode !== "api_key" &&
            (mode === "oidc" || !mode || Boolean(issuer?.includes("cursor")));
          if (accessToken && isCursorOidc) {
            const candidateSub = decodeJwtMeta(accessToken).sub;
            const priorExpired = fallbackState.entry;
            const sameAccount =
              priorExpired !== null &&
              priorExpired.sub !== null &&
              candidateSub !== null &&
              priorExpired.sub === candidateSub;
            const accountKey = (
              sameAccount
                ? priorExpired.accountKey
                : cleanString(entry.email) ?? cleanString(entry.user_id) ?? cleanString(entry.userId) ?? "default"
            ).slice(0, MAX_ACCOUNT_KEY_LENGTH);
            const planHint = sameAccount ? priorExpired.planHint : undefined;
            const selected = considerCandidate(
              { accessToken, accountKey, ...(planHint ? { planHint } : {}) },
              cleanString(entry.expires_at)
            );
            if (selected) return selected;
          }
        }
      }
    } catch {
      // Malformed grok auth.json — ignore silently.
    }
  }

  const finalExpired = fallbackState.entry;
  if (finalExpired) {
    return {
      accessToken: finalExpired.accessToken,
      accountKey: finalExpired.accountKey,
      ...(finalExpired.planHint ? { planHint: finalExpired.planHint } : {}),
    };
  }
  return null;
}

export function mapCursorUsageToSnapshots(
  payload: unknown,
  accountKey: string,
  planHint?: string,
  planMeta?: CursorPlanMeta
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
      rawJson: {
        label: planName,
        ...(planMeta?.isMerged === true ? { isMerged: true } : {}),
      },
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
      nowMs: deps?.nowMs,
      exists: deps?.exists,
      readText: deps?.readText,
    });

  const fetchPlanInfoBestEffort = async (accessToken: string): Promise<{ planName: string; isMerged?: boolean } | null> => {
    try {
      const response = await fetchFn(CURSOR_PLAN_INFO_URL, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
          "connect-protocol-version": "1",
          "user-agent": `tokenizer-cli/${process.env.TOKENIZER_VERSION ?? "dev"}`,
        },
        body: "{}",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) return null;
      const body = (await response.json()) as unknown;
      if (!isPlainObject(body)) return null;
      const planInfo = isPlainObject(body.planInfo) ? body.planInfo : null;
      const planName = cleanString(planInfo?.planName);
      if (!planName) return null;
      return {
        planName,
        ...(body.isMerged === true ? { isMerged: true } : {}),
      };
    } catch {
      return null;
    }
  };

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
        const hasPlanName =
          Boolean(auth.planHint) ||
          (isPlainObject(data) && Boolean(cleanString(data.planName) ?? cleanString(data.plan_name)));
        const initialSnapshots = mapCursorUsageToSnapshots(data, auth.accountKey, auth.planHint);
        if (initialSnapshots.length === 0) {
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
        let snapshots = initialSnapshots;
        if (!hasPlanName) {
          const fetchedPlan = await fetchPlanInfoBestEffort(auth.accessToken);
          if (fetchedPlan) {
            snapshots = mapCursorUsageToSnapshots(
              data,
              auth.accountKey,
              fetchedPlan.planName,
              fetchedPlan.isMerged ? { isMerged: true } : undefined
            );
          }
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
