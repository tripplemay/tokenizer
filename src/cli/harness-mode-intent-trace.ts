import { readState, updateState } from "./config";
import {
  isUtcIsoTimestamp,
  safeHarnessCode,
  safeHarnessProject
} from "@/shared/harness-health";

export const MODE_INTENT_MAX_RETRY_ATTEMPTS = 5;
export const MODE_INTENT_MAX_RETRY_WINDOW_MS = 15 * 60 * 1000;
export const MODE_INTENT_TRACE_LIMIT = 50;
export const MODE_INTENT_RETRY_STALE_MS = 30 * 60 * 1000;

export type ModeIntentRetryRecord = {
  intentId: string;
  projectId: string;
  project: string | null;
  repoKey: string;
  code: string;
  attempts: number;
  firstSeenAt: string;
  lastAttemptAt: string;
};

export type ModeIntentFailureTraceEntry = {
  intentId: string;
  projectId: string;
  project: string | null;
  repoKey: string;
  code: string;
  timestamp: string;
  attempts: number;
  terminal: boolean;
};

export type ModeIntentDeliveryState = {
  retries: Record<string, ModeIntentRetryRecord>;
  failures: ModeIntentFailureTraceEntry[];
};

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const UNSAFE_REPO_PATTERN = /^(?:\/|[A-Za-z]:[\\/]|\\\\)|[\s\\]|\b(?:Bearer|Basic)\b|(?:token|secret|password|key)=/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeId(value: unknown, max = 128, fallback = "invalid"): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed || CONTROL_CHAR_PATTERN.test(trimmed)) return fallback;
  return trimmed.slice(0, max);
}

function safeRepoKey(value: unknown): string {
  if (typeof value !== "string") return "unknown";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200 || CONTROL_CHAR_PATTERN.test(trimmed) || UNSAFE_REPO_PATTERN.test(trimmed)) {
    return "unknown";
  }
  return trimmed;
}

function safeTimestamp(value: unknown, fallback = new Date(0).toISOString()): string {
  return isUtcIsoTimestamp(value) ? value : fallback;
}

function safeAttempts(value: unknown, fallback = 1): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 1_000_000
    ? value
    : fallback;
}

export function modeIntentRetryKey(projectId: string, intentId: string): string {
  return `${safeId(projectId)}:${safeId(intentId)}`;
}

export function parseModeIntentDeliveryState(raw: unknown): ModeIntentDeliveryState {
  const empty: ModeIntentDeliveryState = { retries: {}, failures: [] };
  if (!isRecord(raw)) return empty;

  const retries: Record<string, ModeIntentRetryRecord> = {};
  if (isRecord(raw.retries)) {
    const validRetries: Array<[string, ModeIntentRetryRecord]> = [];
    for (const value of Object.values(raw.retries)) {
      if (!isRecord(value)) continue;
      const intentId = safeId(value.intentId, 128, "");
      const projectId = safeId(value.projectId, 128, "");
      const firstSeenAt = safeTimestamp(value.firstSeenAt, "");
      const lastAttemptAt = safeTimestamp(value.lastAttemptAt, "");
      if (!intentId || !projectId || !firstSeenAt || !lastAttemptAt) continue;
      const key = modeIntentRetryKey(projectId, intentId);
      validRetries.push([
        key,
        {
          intentId,
          projectId,
          project: safeHarnessProject(value.project),
          repoKey: safeRepoKey(value.repoKey),
          code: safeHarnessCode(value.code) ?? "local_error",
          attempts: safeAttempts(value.attempts, 1),
          firstSeenAt,
          lastAttemptAt
        }
      ]);
    }
    validRetries.sort((a, b) => Date.parse(a[1].lastAttemptAt) - Date.parse(b[1].lastAttemptAt));
    for (const [key, item] of validRetries.slice(-MODE_INTENT_TRACE_LIMIT)) {
      retries[key] = item;
    }
  }

  const failures: ModeIntentFailureTraceEntry[] = [];
  if (Array.isArray(raw.failures)) {
    for (const item of raw.failures) {
      if (!isRecord(item)) continue;
      const intentId = safeId(item.intentId, 128, "");
      const projectId = safeId(item.projectId, 128, "");
      const timestamp = safeTimestamp(item.timestamp, "");
      if (!intentId || !projectId || !timestamp || typeof item.terminal !== "boolean") continue;
      failures.push({
        intentId,
        projectId,
        project: safeHarnessProject(item.project),
        repoKey: safeRepoKey(item.repoKey),
        code: safeHarnessCode(item.code) ?? "local_error",
        timestamp,
        attempts: safeAttempts(item.attempts, 1),
        terminal: item.terminal
      });
    }
  }

  return { retries, failures: failures.slice(-MODE_INTENT_TRACE_LIMIT) };
}

function upsertFailureEntry(
  state: ModeIntentDeliveryState,
  entry: ModeIntentFailureTraceEntry
): void {
  const idx = state.failures.findIndex(
    (existing) => existing.projectId === entry.projectId && existing.intentId === entry.intentId
  );
  if (idx !== -1) state.failures.splice(idx, 1);
  state.failures.push(entry);
  if (state.failures.length > MODE_INTENT_TRACE_LIMIT) {
    state.failures.splice(0, state.failures.length - MODE_INTENT_TRACE_LIMIT);
  }
}

function trimRetries(state: ModeIntentDeliveryState): void {
  const entries = Object.entries(state.retries);
  if (entries.length <= MODE_INTENT_TRACE_LIMIT) return;
  entries.sort((a, b) => Date.parse(a[1].lastAttemptAt) - Date.parse(b[1].lastAttemptAt));
  const keep = entries.slice(-MODE_INTENT_TRACE_LIMIT);
  state.retries = Object.fromEntries(keep);
}

export function recordModeIntentRetry(
  state: ModeIntentDeliveryState,
  input: {
    projectId: string;
    intentId: string;
    project: string | null;
    repoKey: string;
    code: string;
    now: Date;
  },
  limits: { maxAttempts: number; maxWindowMs: number } = {
    maxAttempts: MODE_INTENT_MAX_RETRY_ATTEMPTS,
    maxWindowMs: MODE_INTENT_MAX_RETRY_WINDOW_MS
  }
): { attempts: number; firstSeenAt: string; elapsedMs: number; exhausted: boolean } {
  const projectId = safeId(input.projectId);
  const intentId = safeId(input.intentId);
  const key = modeIntentRetryKey(projectId, intentId);
  const nowIso = input.now.toISOString();
  const existing = state.retries[key];
  const attempts = (existing?.attempts ?? 0) + 1;
  const firstSeenAt = existing?.firstSeenAt ?? nowIso;
  const firstSeenMs = Date.parse(firstSeenAt);
  const elapsedMs = Number.isFinite(firstSeenMs) ? Math.max(0, input.now.getTime() - firstSeenMs) : 0;
  const exhausted = attempts >= limits.maxAttempts || (attempts > 1 && elapsedMs >= limits.maxWindowMs);
  const safeCode = safeHarnessCode(input.code) ?? "local_error";
  const safeProject = safeHarnessProject(input.project);
  const normalizedRepo = safeRepoKey(input.repoKey);

  state.retries[key] = {
    intentId,
    projectId,
    project: safeProject,
    repoKey: normalizedRepo,
    code: safeCode,
    attempts,
    firstSeenAt,
    lastAttemptAt: nowIso
  };
  trimRetries(state);

  upsertFailureEntry(state, {
    intentId,
    projectId,
    project: safeProject,
    repoKey: normalizedRepo,
    code: safeCode,
    timestamp: nowIso,
    attempts,
    terminal: exhausted
  });

  return { attempts, firstSeenAt, elapsedMs, exhausted };
}

export function recordModeIntentTerminalFailure(
  state: ModeIntentDeliveryState,
  input: {
    projectId: string;
    intentId: string;
    project: string | null;
    repoKey: string;
    code: string;
    timestamp: string;
  }
): void {
  const projectId = safeId(input.projectId);
  const intentId = safeId(input.intentId);
  const key = modeIntentRetryKey(projectId, intentId);
  const existingRetry = state.retries[key];
  const attempts = existingRetry ? existingRetry.attempts + 1 : 1;

  upsertFailureEntry(state, {
    intentId,
    projectId,
    project: safeHarnessProject(input.project),
    repoKey: safeRepoKey(input.repoKey),
    code: safeHarnessCode(input.code) ?? "local_error",
    timestamp: safeTimestamp(input.timestamp, new Date().toISOString()),
    attempts,
    terminal: true
  });
}

export function clearModeIntentRetry(
  state: ModeIntentDeliveryState,
  projectId: string,
  intentId: string,
  options?: { removeNonTerminalFailure?: boolean }
): boolean {
  const safeProjId = safeId(projectId);
  const safeIntId = safeId(intentId);
  const key = modeIntentRetryKey(safeProjId, safeIntId);
  let changed = false;

  if (Object.prototype.hasOwnProperty.call(state.retries, key)) {
    delete state.retries[key];
    changed = true;
  }

  if (options?.removeNonTerminalFailure) {
    const beforeLen = state.failures.length;
    state.failures = state.failures.filter(
      (entry) => !(entry.projectId === safeProjId && entry.intentId === safeIntId && !entry.terminal)
    );
    if (state.failures.length !== beforeLen) changed = true;
  }

  return changed;
}

export function pruneStaleModeIntentRetries(
  state: ModeIntentDeliveryState,
  activeKeys: Set<string>,
  now: Date
): boolean {
  let changed = false;
  const nowMs = now.getTime();
  for (const [key, record] of Object.entries(state.retries)) {
    if (activeKeys.has(key)) continue;
    const lastMs = Date.parse(record.lastAttemptAt);
    if (!Number.isFinite(lastMs) || nowMs - lastMs >= MODE_INTENT_RETRY_STALE_MS) {
      delete state.retries[key];
      changed = true;
    }
  }
  return changed;
}

export function formatModeIntentTraceLine(entry: ModeIntentFailureTraceEntry): string {
  return `${entry.timestamp}  ${entry.intentId}  code=${entry.code}  status=${entry.terminal ? "terminal" : "retrying"}  attempts=${entry.attempts}  project=${entry.project ?? "-"}`;
}

export function readModeIntentDeliveryState(): ModeIntentDeliveryState {
  return parseModeIntentDeliveryState(readState().modeIntentDelivery);
}

export function writeModeIntentDeliveryState(state: ModeIntentDeliveryState): void {
  updateState({ modeIntentDelivery: state });
}
