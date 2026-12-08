import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { agentFetch } from "@/cli/fetch";
import type { QuotaProvider, QuotaProviderResult, QuotaSnapshotInput } from "./types";

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_ACCOUNT_KEY_LENGTH = 128;
const CN_DEFAULT_BASE_URL = "https://api.kimi.com/coding/v1";
const GLOBAL_DEFAULT_BASE_URL = "https://api.kimi.ai/coding/v1";

const KIMI_RATE_WINDOWS = [
  { key: "limit_5h", windowSeconds: 18_000 },
  { key: "limit_7d", windowSeconds: 604_800 },
  { key: "limit_month_total", windowSeconds: 2_592_000 },
  { key: "limit_month_code", windowSeconds: 2_592_000 },
] as const;

export type KimiCodeAuth = {
  accessToken: string;
  accountKey: string;
  expiresAtMs: number | null;
  usagesUrl: string;
};

export type KimiCodeConfig = {
  baseUrl: string | null;
  credName: string | null;
  region: string | null;
};

export type KimiCodeProviderDeps = {
  homeDir?: string;
  env?: Record<string, string | undefined>;
  exists?: (path: string) => boolean;
  readText?: (path: string) => string;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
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

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function sanitizeMessage(message: string, token: string): string {
  return token ? message.split(token).join("[REDACTED]") : message;
}

function normalizeIsoTimestamp(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined;
  }
  const num = readNum(value);
  if (num != null && num > 0) {
    const ms = num < 1e12 ? num * 1000 : num;
    return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined;
  }
  return undefined;
}

function parseExpiresAtMs(value: unknown): number | null {
  const num = readNum(value);
  if (num != null && num > 0) {
    return num < 1e12 ? num * 1000 : num;
  }
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value.trim());
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  return null;
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlStringValue(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return null;
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === "string" ? parsed : null;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return null;
}

function normalizeTomlSection(header: string): string {
  return header.replace(/["']/g, "").trim();
}

function safeCredentialNameFromOAuthKey(oauthKey: string | null): string | null {
  if (oauthKey === null) return "kimi-code";
  const normalized = oauthKey.startsWith("oauth/") ? oauthKey.slice("oauth/".length) : oauthKey;
  if (
    !normalized ||
    normalized === "." ||
    normalized === ".." ||
    normalized.includes("..") ||
    normalized.includes("/") ||
    normalized.includes("\\") ||
    !/^[A-Za-z0-9._-]+$/.test(normalized)
  ) {
    return null;
  }
  return normalized;
}

export function resolveKimiCodeHome(
  homeDir: string = homedir(),
  env: Record<string, string | undefined> = process.env
): string {
  const override = cleanString(env.KIMI_CODE_HOME);
  if (!override) return join(homeDir, ".kimi-code");
  if (override === "~") return homeDir;
  if (override.startsWith("~/") || override.startsWith("~\\")) {
    return join(homeDir, override.slice(2));
  }
  return override;
}

export function readKimiCodeConfig(
  kimiHome: string,
  io?: { exists?: (path: string) => boolean; readText?: (path: string) => string }
): KimiCodeConfig {
  const exists = io?.exists ?? existsSync;
  const readText = io?.readText ?? ((p: string) => readFileSync(p, "utf8"));

  let baseUrl: string | null = null;
  let oauthKey: string | null = null;
  let region: string | null = null;

  const configPath = join(kimiHome, "config.toml");
  if (exists(configPath)) {
    try {
      const raw = readText(configPath);
      let section = "";
      for (const rawLine of raw.split(/\r?\n/)) {
        const line = stripTomlComment(rawLine).trim();
        if (!line) continue;
        if (line.startsWith("[") && line.endsWith("]") && !line.startsWith("[[")) {
          section = normalizeTomlSection(line.slice(1, -1));
          continue;
        }
        const eqIdx = line.indexOf("=");
        if (eqIdx <= 0) continue;
        const key = line.slice(0, eqIdx).trim().replace(/^["']|["']$/g, "");
        const value = parseTomlStringValue(line.slice(eqIdx + 1));
        if (value == null) continue;
        if (section === "providers.managed:kimi-code" && key === "base_url") {
          baseUrl = cleanString(value);
        } else if (section === "providers.managed:kimi-code.oauth" && key === "key") {
          oauthKey = value.trim();
        }
      }
    } catch {
      /* fail-quiet on malformed config.toml */
    }
  }

  const regionPath = join(kimiHome, "region");
  if (exists(regionPath)) {
    try {
      const rawRegion = cleanString(readText(regionPath));
      if (rawRegion) region = rawRegion.toLowerCase();
    } catch {
      /* ignore missing/unreadable region */
    }
  }

  return {
    baseUrl,
    credName: safeCredentialNameFromOAuthKey(oauthKey),
    region,
  };
}

export function resolveKimiCodeUsagesUrl(options: {
  env?: Record<string, string | undefined>;
  configBaseUrl?: string | null;
  region?: string | null;
}): string | null {
  const rawBase =
    cleanString(options.env?.KIMI_CODE_BASE_URL) ??
    cleanString(options.configBaseUrl) ??
    (options.region === "cn" ? CN_DEFAULT_BASE_URL : GLOBAL_DEFAULT_BASE_URL);

  const trimmed = rawBase.replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const isLoopbackHttp =
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1");
  if (parsed.protocol !== "https:" && !isLoopbackHttp) {
    return null;
  }

  return trimmed.endsWith("/usages") ? trimmed : `${trimmed}/usages`;
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const decoded = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed = JSON.parse(decoded) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function cleanNonPiiAccountKey(value: unknown): string | null {
  const cleaned = cleanString(value);
  if (!cleaned) return null;
  if (cleaned.length > MAX_ACCOUNT_KEY_LENGTH) return null;
  if (cleaned.includes("@") || /[\u0000-\u001F\u007F-\u009F]/.test(cleaned)) return null;
  return cleaned;
}

function deriveKimiAccountKey(jwtPayload: Record<string, unknown> | null, accessToken: string): string {
  const fromJwt =
    cleanNonPiiAccountKey(jwtPayload?.user_id) ?? cleanNonPiiAccountKey(jwtPayload?.sub);
  if (fromJwt) return fromJwt;
  const digest = createHash("sha256").update(accessToken).digest("hex").slice(0, 12);
  return `kimi-${digest}`;
}

export function readKimiCodeAuth(deps?: {
  homeDir?: string;
  env?: Record<string, string | undefined>;
  exists?: (path: string) => boolean;
  readText?: (path: string) => string;
}): KimiCodeAuth | null {
  const homeDir = deps?.homeDir ?? homedir();
  const env = deps?.env ?? process.env;
  const exists = deps?.exists ?? existsSync;
  const readText = deps?.readText ?? ((p: string) => readFileSync(p, "utf8"));

  const kimiHome = resolveKimiCodeHome(homeDir, env);
  const config = readKimiCodeConfig(kimiHome, { exists, readText });
  if (!config.credName) return null;

  const usagesUrl = resolveKimiCodeUsagesUrl({
    env,
    configBaseUrl: config.baseUrl,
    region: config.region,
  });
  if (!usagesUrl) return null;

  const credPath = join(kimiHome, "credentials", `${config.credName}.json`);
  if (!exists(credPath)) return null;

  try {
    const parsed = JSON.parse(readText(credPath)) as unknown;
    if (!isPlainObject(parsed)) return null;

    // Strictly read-only: only read access_token and never read/invoke refresh_token.
    const accessToken = cleanString(parsed.access_token);
    if (!accessToken) return null;

    const jwtPayload = decodeJwtPayload(accessToken);
    const expiresAtMs = parseExpiresAtMs(parsed.expires_at) ?? parseExpiresAtMs(jwtPayload?.exp);
    const accountKey = deriveKimiAccountKey(jwtPayload, accessToken);

    return {
      accessToken,
      accountKey,
      expiresAtMs,
      usagesUrl,
    };
  } catch {
    return null;
  }
}

export function mapKimiUsagesToSnapshots(data: unknown, accountKey: string): QuotaSnapshotInput[] {
  if (!isPlainObject(data)) return [];
  const rows: QuotaSnapshotInput[] = [];

  if (isPlainObject(data.usages)) {
    for (const def of KIMI_RATE_WINDOWS) {
      const entry = data.usages[def.key];
      if (!isPlainObject(entry)) continue;
      const usedRatio = readNum(entry.used_ratio);
      if (usedRatio == null || usedRatio < 0 || usedRatio > 1) continue;
      const resetsAt = normalizeIsoTimestamp(entry.reset_time);
      rows.push({
        provider: "kimi-code",
        accountKey,
        windowKey: def.key,
        utilization: usedRatio,
        unit: "percent",
        ...(resetsAt ? { resetsAt } : {}),
        rawJson: {
          limit_window_seconds: def.windowSeconds,
          used_ratio: usedRatio,
          ...(resetsAt ? { reset_time: resetsAt } : {}),
        },
      });
    }
  }

  if (isPlainObject(data.boosterWallet) && isPlainObject(data.boosterWallet.balance)) {
    const wallet = data.boosterWallet;
    const balance = wallet.balance as Record<string, unknown>;
    const amount = readNum(balance.amount);
    const amountLeft = readNum(balance.amountLeft);
    if (balance.type === "BOOSTER" && amount != null && amount > 0 && amountLeft != null && amountLeft >= 0) {
      const totalCents = Math.round(amount / 1_000_000);
      const balanceCents = Math.max(0, Math.round(amountLeft / 1_000_000));
      if (totalCents > 0) {
        const monthlyChargeLimitEnabled = wallet.monthlyChargeLimitEnabled === true;
        const limitObj = isPlainObject(wallet.monthlyChargeLimit) ? wallet.monthlyChargeLimit : null;
        const usedObj = isPlainObject(wallet.monthlyUsed) ? wallet.monthlyUsed : null;
        const rawMonthlyLimitCents = readNum(limitObj?.priceInCents);
        const monthlyLimitCents =
          rawMonthlyLimitCents != null && rawMonthlyLimitCents > 0 ? Math.round(rawMonthlyLimitCents) : null;
        const rawMonthlyUsedCents = readNum(usedObj?.priceInCents);
        const monthlyUsedCents =
          rawMonthlyUsedCents != null && rawMonthlyUsedCents >= 0 ? Math.round(rawMonthlyUsedCents) : null;
        const currency =
          cleanString(limitObj?.currency) ?? cleanString(usedObj?.currency) ?? "USD";

        const useMonthlyCap =
          monthlyChargeLimitEnabled && monthlyLimitCents != null && monthlyLimitCents > 0 && monthlyUsedCents != null;
        const utilization = useMonthlyCap
          ? clamp01(monthlyUsedCents / monthlyLimitCents)
          : clamp01(1 - balanceCents / totalCents);
        const usedRaw = useMonthlyCap ? monthlyUsedCents : Math.max(0, totalCents - balanceCents);
        const limitRaw = useMonthlyCap ? monthlyLimitCents : totalCents;

        rows.push({
          provider: "kimi-code",
          accountKey,
          windowKey: "booster_wallet",
          utilization,
          usedRaw,
          limitRaw,
          unit: "cents",
          rawJson: {
            balanceCents,
            totalCents,
            monthlyChargeLimitEnabled,
            ...(monthlyLimitCents != null ? { monthlyChargeLimitCents: monthlyLimitCents } : {}),
            ...(monthlyUsedCents != null ? { monthlyUsedCents } : {}),
            currency,
          },
        });
      }
    }
  }

  return rows;
}

export function createKimiCodeProvider(deps?: KimiCodeProviderDeps): QuotaProvider {
  const fetchFn = deps?.fetchImpl ?? agentFetch;
  const nowMs = deps?.nowMs ?? (() => Date.now());
  const getAuth = () =>
    readKimiCodeAuth({
      homeDir: deps?.homeDir,
      env: deps?.env,
      exists: deps?.exists,
      readText: deps?.readText,
    });

  return {
    id: "kimi-code",

    async isConfigured() {
      return getAuth() !== null;
    },

    async fetch(): Promise<QuotaProviderResult> {
      const auth = getAuth();
      if (!auth) {
        return {
          snapshots: [],
          accountKey: null,
          error: { code: "no_auth", message: "Kimi Code credentials missing or invalid" },
        };
      }

      // Kimi access_tokens have a short 900s TTL and are lazily refreshed only
      // inside active CLI sessions. Skip silently when expired so idle devices
      // never call refresh_token or pollute global quota refresh error status.
      if (auth.expiresAtMs != null && auth.expiresAtMs <= nowMs()) {
        return { snapshots: [], accountKey: auth.accountKey };
      }

      try {
        const response = await fetchFn(auth.usagesUrl, {
          headers: {
            authorization: `Bearer ${auth.accessToken}`,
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
            error: {
              code: response.status,
              message: sanitizeMessage(text, auth.accessToken).slice(0, 300),
            },
          };
        }
        const data = (await response.json()) as unknown;
        const snapshots = mapKimiUsagesToSnapshots(data, auth.accountKey);
        if (snapshots.length === 0) {
          return {
            snapshots: [],
            accountKey: auth.accountKey,
            error: {
              code: "invalid_payload",
              message: "Kimi usage response contained no usable quota fields",
            },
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

export const kimiCodeProvider: QuotaProvider = createKimiCodeProvider();
