import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import type { QuotaProvider, QuotaProviderResult, QuotaSnapshotInput } from "./types";

const execFileAsync = promisify(execFile);
const COMMAND_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_ACCOUNT_KEY_LENGTH = 128;

const WINDOW_UNIT_SECONDS: Record<string, number> = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
  w: 604800,
};

type AgyBucket = {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  window?: unknown;
  remaining_fraction?: unknown;
  reset_time?: unknown;
};

type AgyGroup = {
  name?: unknown;
  description?: unknown;
  buckets?: unknown;
};

type AgyUsagePayload = {
  status?: unknown;
  command?: {
    name?: unknown;
    data?: {
      description?: unknown;
      groups?: unknown;
    };
  };
};

export type AntigravityProviderDeps = {
  homeDir?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
  readText?: (path: string) => string;
  runUsageCommand?: (bin: string) => Promise<{ stdout: string; stderr: string }>;
};

export function parseAntigravityWindowSeconds(window: unknown): number | null {
  if (typeof window !== "string") return null;
  const normalized = window.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "weekly") return 604800;
  if (normalized === "daily") return 86400;
  if (normalized === "hourly") return 3600;
  const match = /^(\d+)([smhdw])$/.exec(normalized);
  if (!match) return null;
  const amount = Number(match[1]);
  const unitSeconds = WINDOW_UNIT_SECONDS[match[2]];
  if (!Number.isSafeInteger(amount) || amount <= 0 || !unitSeconds) return null;
  const total = amount * unitSeconds;
  return Number.isSafeInteger(total) && total > 0 ? total : null;
}

export function normalizeAntigravityResetTime(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const ms = Date.parse(trimmed);
  // Antigravity emits the Unix epoch sentinel ("1970-01-01T00:00:00Z") when
  // an unused bucket has no active countdown; omit resetsAt so getQuotaFreshness
  // does not misclassify it as expired.
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return new Date(ms).toISOString();
}

export function readAntigravityAccountKey(
  homeDir = homedir(),
  deps?: { exists?: (path: string) => boolean; readText?: (path: string) => string }
): string {
  const exists = deps?.exists ?? existsSync;
  const readText = deps?.readText ?? ((p: string) => readFileSync(p, "utf8"));
  const candidates = [
    join(homeDir, ".gemini", "antigravity-cli", "installation_id"),
    join(homeDir, ".gemini", "antigravity", "installation_id"),
    join(homeDir, ".gemini", "antigravity-ide", "installation_id"),
  ];
  for (const file of candidates) {
    if (!exists(file)) continue;
    try {
      const value = readText(file).trim().slice(0, MAX_ACCOUNT_KEY_LENGTH);
      if (value) return value;
    } catch {
      // Try next installation_id surface.
    }
  }
  return "default";
}

export function resolveAgyBinary(options?: {
  env?: Record<string, string | undefined>;
  homeDir?: string;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
}): string | null {
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? homedir();
  const plat = options?.platform ?? process.platform;
  const exists = options?.exists ?? existsSync;

  const override = env.AGY_BIN?.trim();
  if (override && exists(override)) return override;

  const names = plat === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];
  const pathSep = plat === "win32" ? ";" : delimiter;
  const pathDirs = (env.PATH ?? "")
    .split(pathSep)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const fallbackDirs = [join(homeDir, ".local", "bin"), join(homeDir, ".gemini", "bin")];

  for (const dir of [...pathDirs, ...fallbackDirs]) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

export function mapAntigravityUsageToSnapshots(payload: unknown, accountKey: string): QuotaSnapshotInput[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
  const data = payload as AgyUsagePayload;
  if (data.status !== "SUCCESS") return [];
  const groups = data.command?.data?.groups;
  if (!Array.isArray(groups)) return [];

  const rows: QuotaSnapshotInput[] = [];
  for (const rawGroup of groups) {
    if (!rawGroup || typeof rawGroup !== "object") continue;
    const group = rawGroup as AgyGroup;
    const groupName = typeof group.name === "string" && group.name.trim() ? group.name.trim() : null;
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];

    for (const rawBucket of buckets) {
      if (!rawBucket || typeof rawBucket !== "object") continue;
      const bucket = rawBucket as AgyBucket;
      const windowKey = typeof bucket.id === "string" ? bucket.id.trim() : "";
      if (!windowKey) continue;

      const remaining =
        typeof bucket.remaining_fraction === "number" &&
        Number.isFinite(bucket.remaining_fraction) &&
        bucket.remaining_fraction >= 0 &&
        bucket.remaining_fraction <= 1
          ? bucket.remaining_fraction
          : null;
      const utilization = remaining != null ? Number(Math.min(1, Math.max(0, 1 - remaining)).toFixed(6)) : undefined;
      const resetsAt = normalizeAntigravityResetTime(bucket.reset_time);
      const limitWindowSeconds = parseAntigravityWindowSeconds(bucket.window);

      rows.push({
        provider: "antigravity",
        accountKey,
        windowKey,
        ...(utilization !== undefined ? { utilization } : {}),
        unit: "percent",
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        rawJson: {
          ...(groupName ? { group: groupName } : {}),
          bucketId: windowKey,
          ...(typeof bucket.name === "string" && bucket.name.trim() ? { bucketName: bucket.name.trim() } : {}),
          ...(typeof bucket.window === "string" && bucket.window.trim() ? { window: bucket.window.trim() } : {}),
          ...(remaining != null ? { remaining_fraction: remaining } : {}),
          ...(typeof bucket.reset_time === "string" && bucket.reset_time.trim()
            ? { reset_time: bucket.reset_time.trim() }
            : {}),
          ...(limitWindowSeconds != null ? { limit_window_seconds: limitWindowSeconds } : {}),
        },
      });
    }
  }

  return rows;
}

export function createAntigravityProvider(deps?: AntigravityProviderDeps): QuotaProvider {
  const runCommand =
    deps?.runUsageCommand ??
    (async (bin: string) => {
      const result = await execFileAsync(bin, ["usage", "--json"], {
        timeout: COMMAND_TIMEOUT_MS,
        maxBuffer: MAX_OUTPUT_BYTES,
      });
      return { stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
    });

  const getBin = () =>
    resolveAgyBinary({
      env: deps?.env,
      homeDir: deps?.homeDir,
      platform: deps?.platform,
      exists: deps?.exists,
    });

  return {
    id: "antigravity",

    async isConfigured() {
      return getBin() !== null;
    },

    async fetch(): Promise<QuotaProviderResult> {
      const bin = getBin();
      const accountKey = readAntigravityAccountKey(deps?.homeDir, {
        exists: deps?.exists,
        readText: deps?.readText,
      });
      if (!bin) {
        return {
          snapshots: [],
          accountKey,
          error: { code: "not_installed", message: "Antigravity CLI (agy) binary not found" },
        };
      }

      try {
        const { stdout } = await runCommand(bin);
        const parsed = JSON.parse(stdout) as AgyUsagePayload;
        if (!parsed || parsed.status !== "SUCCESS" || !Array.isArray(parsed.command?.data?.groups)) {
          return {
            snapshots: [],
            accountKey,
            error: {
              code: "invalid_payload",
              message: `Unexpected agy usage response status=${String(parsed?.status ?? "unknown")}`,
            },
          };
        }
        return {
          snapshots: mapAntigravityUsageToSnapshots(parsed, accountKey),
          accountKey,
        };
      } catch (err) {
        const execErr = err as { code?: unknown; killed?: boolean; message?: string };
        const code = execErr?.killed
          ? "timeout"
          : typeof execErr?.code === "number" || typeof execErr?.code === "string"
            ? execErr.code
            : "command_failed";
        return {
          snapshots: [],
          accountKey,
          error: { code, message: err instanceof Error ? err.message : String(err) },
        };
      }
    },
  };
}

export const antigravityProvider: QuotaProvider = createAntigravityProvider();
