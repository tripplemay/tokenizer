import { createPublicKey, verify as edVerify } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync
} from "node:fs";
import { dirname, join } from "node:path";
import { canonicalJson } from "@/server/harness-sign";
import {
  HARNESS_SYNC_ISSUE_LIMIT,
  safeHarnessCode,
  safeHarnessProject,
  type HarnessSyncIssue
} from "@/shared/harness-health";
import {
  validateSignedSteeringEnvelope,
  type HarnessSignedSteeringEnvelope
} from "@/shared/harness-steering";
import type { TokenizerConfig } from "./config";
import { agentFetch } from "./fetch";
import { discoverHarnessRepos, harnessAgentHeaders, type HarnessRepo } from "./harness";

const REQUEST_TIMEOUT_MS = 30_000;
const TRANSIENT_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_ATTEMPTS = 10;
const RENAME_BACKOFF_MS = 20;

let tempCounter = 0;

export type ApplyHarnessSteeringResult = {
  deliveredSteering: number;
  revokedSteering: number;
  skippedSteering: string[];
  issues: HarnessSyncIssue[];
};

export type LocalSteeringRepoStatus = {
  name: string;
  repoKey: string;
  path: string;
  active: boolean;
  directive: {
    directiveId: string;
    kind: string;
    targetBatch: string | null;
    reason: string;
    issuedAt: string;
    expiresAt: string;
  } | null;
  error: string | null;
};

type SteeringRelayProjectEntry = {
  harnessProjectId: string;
  repoKey: string;
  activeDirective: {
    directiveId: string;
    status: string;
    envelope: unknown;
  } | null;
};

class SteeringRequestError extends Error {
  constructor(
    readonly code: string,
    readonly retryable: boolean
  ) {
    super(code);
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isTransient(error: unknown): boolean {
  return TRANSIENT_CODES.has((error as NodeJS.ErrnoException)?.code ?? "");
}

function makeSteeringIssue(project: string | null, code: string, retryable: boolean): HarnessSyncIssue {
  return {
    operation: "steering",
    project: safeHarnessProject(project),
    code: safeHarnessCode(code) ?? "local_error",
    retryable
  };
}

function isRetryableHttp(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function classifyFetchError(error: unknown): { code: string; retryable: boolean } {
  if (error instanceof SteeringRequestError) return { code: error.code, retryable: error.retryable };
  const name = (error as { name?: unknown } | null)?.name;
  if (name === "TimeoutError" || name === "AbortError") return { code: "timeout", retryable: true };
  return { code: "network_error", retryable: true };
}

function isSymlinkPath(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    return true;
  }
}

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Write `.claude/console/steering.json` atomically with strict 0600 permissions
 * and fsync durability, refusing symlinked parents or targets.
 */
export function writeSteeringFileAtomic(targetPath: string, content: string): void {
  const dir = dirname(targetPath);
  const claudeDir = dirname(dir);
  if (isSymlinkPath(claudeDir) || isSymlinkPath(dir) || isSymlinkPath(targetPath)) {
    throw new Error("symlink_refused");
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (isSymlinkPath(dir) || isSymlinkPath(targetPath)) {
    throw new Error("symlink_refused");
  }

  const temp = `${targetPath}.${process.pid}.${tempCounter++}.tmp`;
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);

  let fd: number | null = null;
  try {
    fd = openSync(temp, flags, 0o600);
    const buf = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    chmodSync(temp, 0o600);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore close failure on cleanup */
      }
    }
    rmSync(temp, { force: true });
    throw error;
  }

  for (let attempt = 0; ; attempt++) {
    try {
      if (isSymlinkPath(targetPath)) {
        rmSync(temp, { force: true });
        throw new Error("symlink_refused");
      }
      renameSync(temp, targetPath);
      return;
    } catch (error) {
      if (attempt >= RENAME_ATTEMPTS - 1 || !isTransient(error)) {
        rmSync(temp, { force: true });
        throw error;
      }
      sleepSync(RENAME_BACKOFF_MS);
    }
  }
}

function verifyEnvelopeSignature(
  envelope: HarnessSignedSteeringEnvelope,
  pubPath: string
): boolean {
  if (isSymlinkPath(pubPath) || !isRegularFile(pubPath)) return false;
  let pubPem: string;
  try {
    pubPem = readFileSync(pubPath, "utf8");
  } catch {
    return false;
  }
  const { sig, ...payload } = envelope;
  try {
    const publicKey = createPublicKey(pubPem);
    return edVerify(
      null,
      Buffer.from(canonicalJson(payload), "utf8"),
      publicKey,
      Buffer.from(sig, "base64")
    );
  } catch {
    return false;
  }
}

async function ackRelayDirective(
  config: TokenizerConfig,
  deviceToken: string,
  directiveId: string,
  outcome: "delivered" | "rejected",
  error?: string
): Promise<void> {
  const baseUrl = config.serverUrl.replace(/\/+$/, "");
  await agentFetch(`${baseUrl}/api/harness/steering/relay`, {
    method: "POST",
    headers: harnessAgentHeaders(deviceToken, true),
    body: JSON.stringify({
      directiveId,
      outcome,
      ...(error ? { error } : {})
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
}

function parseRelayPayload(raw: string): SteeringRelayProjectEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SteeringRequestError("invalid_response", false);
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { projects?: unknown }).projects)) {
    throw new SteeringRequestError("invalid_response", false);
  }
  const items: SteeringRelayProjectEntry[] = [];
  for (const entry of (parsed as { projects: unknown[] }).projects) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.harnessProjectId !== "string" || typeof rec.repoKey !== "string") continue;
    const rawActive = rec.activeDirective;
    if (rawActive === null) {
      items.push({ harnessProjectId: rec.harnessProjectId, repoKey: rec.repoKey, activeDirective: null });
      continue;
    }
    if (rawActive && typeof rawActive === "object") {
      const active = rawActive as Record<string, unknown>;
      if (typeof active.directiveId === "string" && typeof active.status === "string") {
        items.push({
          harnessProjectId: rec.harnessProjectId,
          repoKey: rec.repoKey,
          activeDirective: {
            directiveId: active.directiveId,
            status: active.status,
            envelope: active.envelope
          }
        });
      }
    }
  }
  return items;
}

/**
 * Step 5 of harness sync: synchronize signed steering directives to each matched
 * repository's `.claude/console/steering.json`. Strictly advisory-only: never modifies
 * progress.json, features.json, autonomy-policy.json, or creates git commits.
 */
export async function applyHarnessSteeringDirectives(
  config: TokenizerConfig
): Promise<ApplyHarnessSteeringResult> {
  const repos = discoverHarnessRepos(config);
  if (repos.length === 0) {
    return { deliveredSteering: 0, revokedSteering: 0, skippedSteering: [], issues: [] };
  }

  const { readCredentials } = await import("./config");
  const credentials = readCredentials();
  const baseUrl = config.serverUrl.replace(/\/+$/, "");

  const response = await agentFetch(`${baseUrl}/api/harness/steering/relay`, {
    headers: harnessAgentHeaders(credentials.deviceToken),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });

  if (!response.ok) {
    throw new SteeringRequestError(`http_${response.status}`, isRetryableHttp(response.status));
  }

  const rawText = typeof response.text === "function"
    ? await response.text()
    : JSON.stringify(await response.json());
  const remoteProjects = parseRelayPayload(rawText);

  const repoByKey = new Map<string, HarnessRepo>();
  for (const repo of repos) {
    repoByKey.set(repo.repoKey, repo);
  }

  let deliveredSteering = 0;
  let revokedSteering = 0;
  const skippedSteering: string[] = [];
  const issues: HarnessSyncIssue[] = [];
  const pushIssue = (project: string | null, code: string, retryable: boolean) => {
    if (issues.length < HARNESS_SYNC_ISSUE_LIMIT) {
      issues.push(makeSteeringIssue(project, code, retryable));
    }
  };

  for (const remote of remoteProjects) {
    const repo = repoByKey.get(remote.repoKey);
    if (!repo) continue;

    const consoleDir = join(repo.path, ".claude", "console");
    const steeringPath = join(consoleDir, "steering.json");
    const pubPath = join(consoleDir, "console.pub");

    if (isSymlinkPath(join(repo.path, ".claude")) || isSymlinkPath(consoleDir) || isSymlinkPath(steeringPath)) {
      skippedSteering.push(`${repo.name}: symlink_refused`);
      pushIssue(repo.name, "symlink_refused", false);
      continue;
    }

    if (!remote.activeDirective) {
      if (isRegularFile(steeringPath)) {
        try {
          unlinkSync(steeringPath);
          revokedSteering += 1;
        } catch {
          skippedSteering.push(`${repo.name}: remove_failed`);
          pushIssue(repo.name, "remove_failed", true);
        }
      }
      continue;
    }

    const validated = validateSignedSteeringEnvelope(remote.activeDirective.envelope, {
      now: new Date(),
      expectedRepoKey: repo.repoKey
    });
    if (!validated.ok) {
      skippedSteering.push(`${repo.name}: ${validated.code}`);
      pushIssue(repo.name, validated.code, false);
      await ackRelayDirective(config, credentials.deviceToken, remote.activeDirective.directiveId, "rejected", validated.code).catch(() => {});
      continue;
    }

    if (isSymlinkPath(pubPath) || !isRegularFile(pubPath)) {
      skippedSteering.push(`${repo.name}: console_pub_missing`);
      pushIssue(repo.name, "console_pub_missing", false);
      continue;
    }

    if (!verifyEnvelopeSignature(validated.value, pubPath)) {
      skippedSteering.push(`${repo.name}: invalid_steering_signature`);
      pushIssue(repo.name, "invalid_steering_signature", false);
      await ackRelayDirective(config, credentials.deviceToken, remote.activeDirective.directiveId, "rejected", "invalid_signature").catch(() => {});
      continue;
    }

    const serialized = `${JSON.stringify(validated.value, null, 2)}\n`;
    let existingContent: string | null = null;
    if (isRegularFile(steeringPath)) {
      try {
        existingContent = readFileSync(steeringPath, "utf8");
      } catch {
        existingContent = null;
      }
    }

    const changed = existingContent !== serialized;
    if (changed) {
      try {
        writeSteeringFileAtomic(steeringPath, serialized);
      } catch (error) {
        const { code, retryable } = classifyFetchError(error);
        skippedSteering.push(`${repo.name}: ${code}`);
        pushIssue(repo.name, code, retryable);
        continue;
      }
    }

    if (remote.activeDirective.status === "pending") {
      try {
        await ackRelayDirective(config, credentials.deviceToken, remote.activeDirective.directiveId, "delivered");
        deliveredSteering += 1;
      } catch (error) {
        const { code, retryable } = classifyFetchError(error);
        skippedSteering.push(`${repo.name}: ack_${code}`);
        pushIssue(repo.name, code, retryable);
      }
    } else if (changed) {
      deliveredSteering += 1;
    }
  }

  return {
    deliveredSteering,
    revokedSteering,
    skippedSteering,
    issues
  };
}

export function readLocalSteeringStatus(repos: HarnessRepo[]): LocalSteeringRepoStatus[] {
  const now = new Date();
  return repos.map((repo) => {
    const steeringPath = join(repo.path, ".claude", "console", "steering.json");
    if (isSymlinkPath(steeringPath)) {
      return {
        name: repo.name,
        repoKey: repo.repoKey,
        path: repo.path,
        active: false,
        directive: null,
        error: "symlink_refused"
      };
    }
    if (!isRegularFile(steeringPath)) {
      return {
        name: repo.name,
        repoKey: repo.repoKey,
        path: repo.path,
        active: false,
        directive: null,
        error: null
      };
    }

    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(steeringPath, "utf8"));
    } catch {
      return {
        name: repo.name,
        repoKey: repo.repoKey,
        path: repo.path,
        active: false,
        directive: null,
        error: "invalid_json"
      };
    }

    const checked = validateSignedSteeringEnvelope(raw, {
      now,
      expectedRepoKey: repo.repoKey
    });
    if (!checked.ok) {
      return {
        name: repo.name,
        repoKey: repo.repoKey,
        path: repo.path,
        active: false,
        directive: null,
        error: checked.code
      };
    }

    const env = checked.value;
    return {
      name: repo.name,
      repoKey: repo.repoKey,
      path: repo.path,
      active: true,
      directive: {
        directiveId: env.directive_id,
        kind: env.kind,
        targetBatch: env.target_batch,
        reason: env.reason,
        issuedAt: env.issued_at,
        expiresAt: env.expires_at
      },
      error: null
    };
  });
}
