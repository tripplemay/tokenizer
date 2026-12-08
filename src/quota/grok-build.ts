import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { agentFetch } from "@/cli/fetch";
import { resolveGrokHome } from "@/parsers/grok-build";
import type { QuotaProvider, QuotaProviderResult, QuotaSnapshotInput } from "./types";

const GROK_BILLING_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_ACCOUNT_KEY_LENGTH = 128;
const MAX_PRODUCTS = 10;

export type GrokAuth = {
  accessToken: string;
  accountKey: string;
  expiresAt?: string;
};

export type GrokBuildProviderDeps = {
  homeDir?: string;
  env?: Record<string, string | undefined>;
  exists?: (path: string) => boolean;
  readText?: (path: string) => string;
  fetchImpl?: typeof fetch;
};

type BillingAmount = { val?: unknown } | number;

type GrokBillingPayload = {
  subscription_tier?: unknown;
  plan?: unknown;
  tier?: unknown;
  credit_usage_percent?: unknown;
  creditUsagePercent?: unknown;
  billingPeriodStart?: unknown;
  billingPeriodEnd?: unknown;
  config?: {
    monthlyLimit?: BillingAmount;
    weeklyLimit?: BillingAmount;
    used?: BillingAmount;
    onDemandCap?: BillingAmount;
    onDemandUsed?: BillingAmount;
    creditUsagePercent?: unknown;
    credit_usage_percent?: unknown;
    billingPeriodStart?: unknown;
    billingPeriodEnd?: unknown;
  };
  usage?: {
    creditUsage?: unknown;
    totalUsed?: unknown;
    creditUsagePercent?: unknown;
  };
  products?: unknown;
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

function readAmountVal(value: unknown): number | null {
  const direct = readNum(value);
  if (direct != null) return direct;
  if (isPlainObject(value)) return readNum(value.val);
  return null;
}

function sanitizeMessage(message: string, token: string): string {
  return token ? message.split(token).join("[REDACTED]") : message;
}

function normalizeIsoTimestamp(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value;
    return ms > 0 ? new Date(ms).toISOString() : undefined;
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return new Date(ms).toISOString();
}

function computeWindowSeconds(start: unknown, end: unknown): number | undefined {
  const startIso = normalizeIsoTimestamp(start);
  const endIso = normalizeIsoTimestamp(end);
  if (!startIso || !endIso) return undefined;
  const diffSeconds = Math.round((Date.parse(endIso) - Date.parse(startIso)) / 1000);
  // Only emit limit_window_seconds when exact integer hour/day/week boundary so
  // e.g. 23:59:59 billing periods don't render awkward "604,799 seconds" labels.
  if (!Number.isSafeInteger(diffSeconds) || diffSeconds <= 0 || diffSeconds % 3600 !== 0) return undefined;
  return diffSeconds;
}

// Read-only access to $GROK_HOME/auth.json (default ~/.grok/auth.json).
// Picks OAuth credentials only; ignores standalone API keys (xai-...), never
// writes to disk, and never invokes refresh_token.
export function readGrokAuthFile(
  homeDir = homedir(),
  env?: Record<string, string | undefined>,
  deps?: { exists?: (path: string) => boolean; readText?: (path: string) => string }
): GrokAuth | null {
  const exists = deps?.exists ?? existsSync;
  const readText = deps?.readText ?? ((p: string) => readFileSync(p, "utf8"));
  const authPath = join(resolveGrokHome(homeDir, env), "auth.json");
  if (!exists(authPath)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readText(authPath));
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;

  const extractAccountKey = (entry: Record<string, unknown>, keyHint?: string): string => {
    const candidate =
      cleanString(entry.email) ??
      cleanString(entry.user_id) ??
      cleanString(entry.userId) ??
      (keyHint && keyHint.includes("::") ? cleanString(keyHint.split("::").slice(1).join("::")) : null) ??
      "default";
    return candidate.slice(0, MAX_ACCOUNT_KEY_LENGTH);
  };

  for (const [entryKey, rawEntry] of Object.entries(parsed)) {
    if (!isPlainObject(rawEntry)) continue;
    const mode = cleanString(rawEntry.auth_mode);
    const token = cleanString(rawEntry.key) ?? cleanString(rawEntry.access_token);
    if (!token) continue;
    const isOauthEntry =
      mode === "oauth" ||
      (entryKey.startsWith("https://auth.x.ai::") && mode !== "api_key" && !token.startsWith("xai-"));
    if (!isOauthEntry) continue;
    return {
      accessToken: token,
      accountKey: extractAccountKey(rawEntry, entryKey),
      ...(cleanString(rawEntry.expires_at) ? { expiresAt: cleanString(rawEntry.expires_at)! } : {}),
    };
  }

  // Flat fallback shape
  const flatMode = cleanString(parsed.auth_mode);
  const flatToken = cleanString(parsed.key) ?? cleanString(parsed.access_token);
  if (flatToken && flatMode === "oauth") {
    return {
      accessToken: flatToken,
      accountKey: extractAccountKey(parsed),
      ...(cleanString(parsed.expires_at) ? { expiresAt: cleanString(parsed.expires_at)! } : {}),
    };
  }

  return null;
}

export function mapGrokBillingToSnapshots(payload: unknown, accountKey: string): QuotaSnapshotInput[] {
  if (!isPlainObject(payload)) return [];
  const data = payload as GrokBillingPayload;
  const rows: QuotaSnapshotInput[] = [];

  const tier = cleanString(data.subscription_tier) ?? cleanString(data.plan) ?? cleanString(data.tier);
  if (tier) {
    rows.push({
      provider: "grok-build",
      accountKey,
      windowKey: "plan",
      unit: "label",
      rawJson: { label: tier },
    });
  }

  const config = isPlainObject(data.config) ? data.config : undefined;
  const usage = isPlainObject(data.usage) ? data.usage : undefined;

  const used =
    readAmountVal(config?.used) ??
    readNum(usage?.creditUsage) ??
    readNum(usage?.totalUsed);
  const limit =
    readAmountVal(config?.monthlyLimit) ??
    readAmountVal(config?.weeklyLimit);
  const pctUsed =
    readNum(config?.creditUsagePercent) ??
    readNum(config?.credit_usage_percent) ??
    readNum(usage?.creditUsagePercent) ??
    readNum(data.creditUsagePercent) ??
    readNum(data.credit_usage_percent);

  let utilization: number | undefined;
  if (pctUsed != null && pctUsed >= 0) {
    utilization = Number(Math.min(1, Math.max(0, pctUsed / 100)).toFixed(6));
  } else if (used != null && used >= 0 && limit != null && limit > 0) {
    utilization = Number(Math.min(1, Math.max(0, used / limit)).toFixed(6));
  }

  const resetsAt = normalizeIsoTimestamp(config?.billingPeriodEnd ?? data.billingPeriodEnd);
  const limitWindowSeconds = computeWindowSeconds(
    config?.billingPeriodStart ?? data.billingPeriodStart,
    config?.billingPeriodEnd ?? data.billingPeriodEnd
  );

  const products = Array.isArray(data.products)
    ? data.products
        .filter((item): item is Record<string, unknown> => isPlainObject(item))
        .map((item) => {
          const product = cleanString(item.product);
          const usagePercent = readNum(item.usagePercent);
          return product && usagePercent != null && usagePercent >= 0
            ? { product, usagePercent: Number(usagePercent.toFixed(2)) }
            : null;
        })
        .filter((item): item is { product: string; usagePercent: number } => item !== null)
        .slice(0, MAX_PRODUCTS)
    : [];

  if (utilization !== undefined || (limit != null && limit > 0)) {
    rows.push({
      provider: "grok-build",
      accountKey,
      windowKey: "credits_pool",
      ...(utilization !== undefined ? { utilization } : {}),
      ...(used != null && used >= 0 ? { usedRaw: used } : {}),
      ...(limit != null && limit > 0 ? { limitRaw: limit } : {}),
      unit: "percent",
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      rawJson: {
        ...(used != null && used >= 0 ? { used } : {}),
        ...(limit != null && limit > 0 ? { limit } : {}),
        ...(limitWindowSeconds !== undefined ? { limit_window_seconds: limitWindowSeconds } : {}),
        ...(products.length > 0 ? { products } : {}),
      },
    });
  }

  const onDemandCap = readAmountVal(config?.onDemandCap);
  const onDemandUsed = readAmountVal(config?.onDemandUsed) ?? 0;
  if (onDemandCap != null && onDemandCap > 0) {
    const onDemandUtil = Number(Math.min(1, Math.max(0, onDemandUsed / onDemandCap)).toFixed(6));
    rows.push({
      provider: "grok-build",
      accountKey,
      windowKey: "on_demand",
      utilization: onDemandUtil,
      usedRaw: Math.max(0, onDemandUsed),
      limitRaw: onDemandCap,
      unit: "percent",
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      rawJson: {
        used: Math.max(0, onDemandUsed),
        limit: onDemandCap,
        ...(limitWindowSeconds !== undefined ? { limit_window_seconds: limitWindowSeconds } : {}),
      },
    });
  }

  return rows;
}

export function createGrokBuildProvider(deps?: GrokBuildProviderDeps): QuotaProvider {
  const fetchFn = deps?.fetchImpl ?? agentFetch;
  const getAuth = () =>
    readGrokAuthFile(deps?.homeDir, deps?.env, {
      exists: deps?.exists,
      readText: deps?.readText,
    });

  return {
    id: "grok-build",

    async isConfigured() {
      return getAuth() !== null;
    },

    async fetch(): Promise<QuotaProviderResult> {
      const auth = getAuth();
      if (!auth) {
        return {
          snapshots: [],
          accountKey: null,
          error: { code: "no_auth", message: "Grok auth.json missing or has no OAuth credential" },
        };
      }

      try {
        const response = await fetchFn(GROK_BILLING_URL, {
          headers: {
            authorization: `Bearer ${auth.accessToken}`,
            "x-xai-token-auth": "xai-grok-cli",
            accept: "application/json",
            "user-agent": `tokenizer-cli/${process.env.TOKENIZER_VERSION ?? "dev"}`,
          },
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
        const snapshots = mapGrokBillingToSnapshots(data, auth.accountKey);
        if (snapshots.length === 0) {
          return {
            snapshots: [],
            accountKey: auth.accountKey,
            error: { code: "invalid_payload", message: "Grok billing response contained no usable quota fields" },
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

export const grokBuildProvider: QuotaProvider = createGrokBuildProvider();
