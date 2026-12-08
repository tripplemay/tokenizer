import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { hostname, homedir, platform } from "node:os";
import { join } from "node:path";
import { updateFileAtomic, writeFileAtomic } from "@/cli/atomic-file";
import { restrictToCurrentUser } from "@/cli/file-permissions";
import { DeviceInput } from "@/shared/usage";

export type TokenizerLiveSessionConfig = {
  enabled: boolean;
  projects?: string[];
};

export type TokenizerConfig = {
  serverUrl: string;
  projectRoots: string[];
  sources: {
    claude: boolean;
    codex: boolean;
    opencode: boolean;
    aider: boolean;
    kimicode: boolean;
    antigravity?: boolean;
    grokBuild?: boolean;
    cursor?: boolean;
  };
  liveSession?: TokenizerLiveSessionConfig;
};

export type TokenizerCredentials = {
  deviceToken: string;
};

export const configPath = join(homedir(), ".tokenizer", "config.json");
export const devicePath = join(homedir(), ".tokenizer", "device.json");
export const credentialsPath = join(homedir(), ".tokenizer", "credentials.json");
export const queuePath = join(homedir(), ".tokenizer", "queue.jsonl");
export const queueAckPath = join(homedir(), ".tokenizer", "queue.ack.jsonl");
export const statePath = join(homedir(), ".tokenizer", "state.json");

export function defaultConfig(): TokenizerConfig {
  return {
    serverUrl: "http://localhost:3000",
    projectRoots: [join(homedir(), "project")],
    sources: { claude: true, codex: true, opencode: true, aider: true, kimicode: true, antigravity: true, grokBuild: true, cursor: true }
  };
}

export function ensureConfig(options?: { deviceName?: string }): TokenizerConfig {
  const hadConfig = existsSync(configPath);
  if (!hadConfig) {
    writeFileAtomic(configPath, `${JSON.stringify(defaultConfig(), null, 2)}\n`);
  }
  ensureDevice({ ...options, preferLegacyId: hadConfig && !existsSync(devicePath) });
  return readConfig();
}

export function readConfig(): TokenizerConfig {
  if (!existsSync(configPath)) {
    throw new Error(`Missing config. Run: tokenizer init`);
  }
  const stored = JSON.parse(readFileSync(configPath, "utf8")) as TokenizerConfig;
  // Backfill source flags so an existing install (whose config.json was
  // written before a new source was added) auto-enables it on next read,
  // instead of needing a manual `tokenizer configure` to flip the flag.
  const defaults = defaultConfig();
  stored.sources = { ...defaults.sources, ...stored.sources };
  return stored;
}

export function writeConfig(config: TokenizerConfig) {
  writeFileAtomic(configPath, `${JSON.stringify(config, null, 2)}\n`);
}

export function configure(options: {
  serverUrl?: string;
  projectRoot?: string;
  sources?: Partial<TokenizerConfig["sources"]>;
  liveSession?: boolean;
  liveSessionProjects?: string[];
}) {
  const current = existsSync(configPath) ? readConfig() : defaultConfig();
  const projectRoots = options.projectRoot ? [options.projectRoot] : current.projectRoots;
  const nextLiveSession: TokenizerLiveSessionConfig | undefined =
    options.liveSession !== undefined || options.liveSessionProjects !== undefined
      ? {
          enabled: options.liveSession ?? current.liveSession?.enabled ?? false,
          ...(options.liveSessionProjects !== undefined
            ? { projects: options.liveSessionProjects }
            : current.liveSession?.projects
              ? { projects: current.liveSession.projects }
              : {}),
        }
      : current.liveSession;
  const config: TokenizerConfig = {
    ...current,
    serverUrl: options.serverUrl ?? current.serverUrl,
    projectRoots,
    sources: { ...current.sources, ...options.sources },
    ...(nextLiveSession !== undefined ? { liveSession: nextLiveSession } : {}),
  };
  writeConfig(config);
  return config;
}

export function ensureDevice(options?: { deviceName?: string; preferLegacyId?: boolean }): DeviceInput {
  if (!existsSync(devicePath)) {
    const name = options?.deviceName || hostname();
    const device: DeviceInput = {
      id: options?.preferLegacyId ? "dev_local_legacy" : `dev_${randomUUID().replace(/-/g, "")}`,
      name,
      hostname: hostname(),
      platform: platform(),
      metadata: { createdAt: new Date().toISOString() }
    };
    writeFileAtomic(devicePath, `${JSON.stringify(device, null, 2)}\n`);
    return device;
  }

  const device = readDevice();
  if (options?.deviceName && options.deviceName !== device.name) {
    const updated = { ...device, name: options.deviceName };
    writeFileAtomic(devicePath, `${JSON.stringify(updated, null, 2)}\n`);
    return updated;
  }
  return device;
}

export function readDevice(): DeviceInput {
  if (!existsSync(devicePath)) return ensureDevice();
  return JSON.parse(readFileSync(devicePath, "utf8")) as DeviceInput;
}

export function writeDevice(device: DeviceInput) {
  writeFileAtomic(devicePath, `${JSON.stringify(device, null, 2)}\n`);
}

export function readCredentials(): TokenizerCredentials {
  if (!existsSync(credentialsPath)) throw new Error(`Missing credentials. Run: tokenizer enroll --enroll-token <token>`);
  return JSON.parse(readFileSync(credentialsPath, "utf8")) as TokenizerCredentials;
}

export function writeCredentials(credentials: TokenizerCredentials) {
  writeFileAtomic(credentialsPath, `${JSON.stringify(credentials, null, 2)}\n`);
  const restricted = restrictToCurrentUser(credentialsPath);
  if (!restricted.ok) {
    // Loud, not fatal: enrollment should still complete, but a device token
    // that other local accounts can read must never fail silently.
    console.warn(`Warning: could not restrict permissions on ${credentialsPath} (${restricted.method}): ${restricted.error}`);
  }
}

export type TokenizerState = {
  lastSyncStatus?: "success" | "failed";
  lastError?: string;
  lastQuotaRefreshAt?: string;
  lastQuotaRefreshStatus?: "success" | "failed";
  lastEventActivityAt?: string;
  quotaAuthErrors?: Record<string, { code: number | string; lastFailedAt: string; consecutiveFailures: number }>;
  modeIntentDelivery?: unknown;
  liveSessionCursors?: Record<string, unknown>;
  [key: string]: unknown;
};

export function readState(): TokenizerState {
  if (!existsSync(statePath)) return {};
  try {
    return JSON.parse(readFileSync(statePath, "utf8")) as TokenizerState;
  } catch {
    return {};
  }
}

export function updateState(patch: Record<string, unknown>, path = statePath) {
  // Read and write under one lock: the scheduled task and a manual
  // `tokenizer run` genuinely overlap, and the old unlocked
  // read-then-write silently dropped one side's update.
  updateFileAtomic(path, (current) => {
    let parsed: Record<string, unknown> = {};
    if (current) {
      // Tolerate a torn file the same way readState does, so one bad write
      // can't wedge every future update.
      try {
        parsed = JSON.parse(current) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
    }
    return `${JSON.stringify({ ...parsed, ...patch }, null, 2)}\n`;
  });
}
