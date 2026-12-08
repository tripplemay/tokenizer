import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeHarnessRepoKey } from "@/shared/harness-mode-intent";
import {
  HARNESS_SYNC_ISSUE_LIMIT,
  type HarnessSyncIssue
} from "@/shared/harness-health";
import {
  MAX_LIVE_EVENTS_PER_PROJECT,
  MAX_LIVE_PROJECTS_PER_BATCH,
  type HarnessLiveEventInput,
  type HarnessLiveProjectBatch,
  sanitizeLiveEventDetail,
  sanitizeLiveEventValue
} from "@/shared/harness-live";
import {
  readCredentials,
  readState,
  updateState,
  type TokenizerConfig,
  type TokenizerState
} from "./config";
import { agentFetch } from "./fetch";
import {
  discoverHarnessRepos,
  harnessAgentHeaders,
  issueFromError,
  requestError,
  type HarnessRepo
} from "./harness";

const LIVE_REQUEST_TIMEOUT_MS = 15_000;

export type HarnessLiveCursor = {
  lastSeq: number;
  batch: string | null;
  headSha: string | null;
  gateId: string | null;
  haltCondition: string | null;
  features: Record<string, string>;
};

export type LiveRepoObservation = {
  repoKey: string;
  name: string;
  batch: string | null;
  headSha: string | null;
  headSubject: string | null;
  gateId: string | null;
  gateKind: string | null;
  gateDetail: string | null;
  haltCondition: string | null;
  haltDetail: string | null;
  features: Array<{ id: string; status: string; title?: string | null }>;
};

export type LiveSessionReportResult = {
  sentProjects: number;
  sentEvents: number;
  skippedLive: string[];
  issues: HarnessSyncIssue[];
};

export function isLiveSessionEnabledForRepo(
  config: TokenizerConfig,
  repo: Pick<HarnessRepo, "name" | "repoKey">
): boolean {
  if (config.liveSession?.enabled !== true) return false;
  const allow = config.liveSession.projects;
  if (!Array.isArray(allow) || allow.length === 0) return true;
  const repoKeyNorm = normalizeHarnessRepoKey(repo.repoKey)?.toLowerCase();
  const repoNameNorm = repo.name.trim().toLowerCase();
  return allow.some((entry) => {
    if (typeof entry !== "string") return false;
    const trimmed = entry.trim().toLowerCase();
    if (!trimmed) return false;
    return trimmed === repoNameNorm || (repoKeyNorm != null && trimmed === repoKeyNorm);
  });
}

export function nextMonotonicSeq(prevSeq: number, nowMs: number): number {
  const safeNow = Number.isFinite(nowMs) && nowMs > 0 ? Math.trunc(nowMs) : Date.now();
  const safePrev = Number.isSafeInteger(prevSeq) && prevSeq >= 0 ? prevSeq : 0;
  return Math.max(safeNow * 1000, safePrev + 1);
}

function sanitizeCursor(raw: unknown): HarnessLiveCursor | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const lastSeq =
    typeof obj.lastSeq === "number" && Number.isSafeInteger(obj.lastSeq) && obj.lastSeq >= 0
      ? obj.lastSeq
      : null;
  if (lastSeq === null) return null;

  const features: Record<string, string> = {};
  if (obj.features && typeof obj.features === "object" && !Array.isArray(obj.features)) {
    for (const [k, v] of Object.entries(obj.features as Record<string, unknown>)) {
      if (typeof k === "string" && typeof v === "string") {
        features[k] = v;
      }
    }
  }

  return {
    lastSeq,
    batch: typeof obj.batch === "string" ? obj.batch : null,
    headSha: typeof obj.headSha === "string" ? obj.headSha : null,
    gateId: typeof obj.gateId === "string" ? obj.gateId : null,
    haltCondition: typeof obj.haltCondition === "string" ? obj.haltCondition : null,
    features
  };
}

export function readLiveSessionCursors(state: TokenizerState): Record<string, HarnessLiveCursor> {
  const out: Record<string, HarnessLiveCursor> = {};
  if (!state.liveSessionCursors || typeof state.liveSessionCursors !== "object" || Array.isArray(state.liveSessionCursors)) {
    return out;
  }
  for (const [key, value] of Object.entries(state.liveSessionCursors)) {
    const parsed = sanitizeCursor(value);
    if (parsed) out[key] = parsed;
  }
  return out;
}

export function diffHarnessLiveEvents(
  prev: HarnessLiveCursor | null,
  curr: LiveRepoObservation,
  now: Date
): { events: HarnessLiveEventInput[]; nextCursor: HarnessLiveCursor } {
  const nowMs = now.getTime();
  const occurredAt = now.toISOString();
  const nextFeatures: Record<string, string> = {};
  for (const f of curr.features) {
    nextFeatures[f.id] = f.status;
  }

  // First observation (or recovered from missing/corrupt state): record cursor
  // baseline with empty keepalive events so we refresh liveSessionAt without
  // fabricating historical transitions.
  if (!prev) {
    const baselineSeq = nextMonotonicSeq(0, nowMs);
    return {
      events: [],
      nextCursor: {
        lastSeq: baselineSeq,
        batch: curr.batch,
        headSha: curr.headSha,
        gateId: curr.gateId,
        haltCondition: curr.haltCondition,
        features: nextFeatures
      }
    };
  }

  const batch = sanitizeLiveEventValue(curr.batch);
  const events: HarnessLiveEventInput[] = [];
  let cursorSeq = prev.lastSeq;

  const pushEvent = (
    kind: HarnessLiveEventInput["kind"],
    fields: Omit<HarnessLiveEventInput, "seq" | "kind" | "occurredAt" | "batch">
  ) => {
    if (events.length >= MAX_LIVE_EVENTS_PER_PROJECT) return;
    cursorSeq = nextMonotonicSeq(cursorSeq, nowMs);
    events.push({
      seq: cursorSeq,
      kind,
      batch,
      feature: fields.feature ?? null,
      fromValue: fields.fromValue ?? null,
      toValue: fields.toValue ?? null,
      detail: fields.detail ?? null,
      occurredAt
    });
  };

  if (prev.batch !== curr.batch) {
    pushEvent("batch_change", {
      fromValue: sanitizeLiveEventValue(prev.batch),
      toValue: sanitizeLiveEventValue(curr.batch)
    });
  }

  for (const f of curr.features) {
    const prevStatus = prev.features[f.id] ?? null;
    if (prevStatus !== f.status) {
      if (prevStatus === null && f.status === "pending") continue;
      pushEvent("feature_status_change", {
        feature: sanitizeLiveEventValue(f.id),
        fromValue: sanitizeLiveEventValue(prevStatus),
        toValue: sanitizeLiveEventValue(f.status),
        detail: sanitizeLiveEventDetail(f.title)
      });
    }
  }

  if (curr.gateId && curr.gateId !== prev.gateId) {
    pushEvent("gate_raised", {
      fromValue: sanitizeLiveEventValue(curr.gateId),
      toValue: sanitizeLiveEventValue(curr.gateKind),
      detail: sanitizeLiveEventDetail(curr.gateDetail)
    });
  } else if (prev.gateId && curr.gateId !== prev.gateId) {
    pushEvent("gate_cleared", {
      fromValue: sanitizeLiveEventValue(prev.gateId)
    });
  }

  if (curr.headSha && prev.headSha && curr.headSha !== prev.headSha) {
    pushEvent("head_advance", {
      fromValue: sanitizeLiveEventValue(prev.headSha.slice(0, 12)),
      toValue: sanitizeLiveEventValue(curr.headSha.slice(0, 12)),
      detail: sanitizeLiveEventDetail(curr.headSubject)
    });
  }

  if (curr.haltCondition && curr.haltCondition !== prev.haltCondition) {
    pushEvent("autonomy_halt", {
      toValue: sanitizeLiveEventValue(curr.haltCondition),
      detail: sanitizeLiveEventDetail(curr.haltDetail)
    });
  }

  return {
    events,
    nextCursor: {
      lastSeq: cursorSeq,
      batch: curr.batch,
      headSha: curr.headSha,
      gateId: curr.gateId,
      haltCondition: curr.haltCondition,
      features: nextFeatures
    }
  };
}

function readJsonSafe<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

function gitSafe(args: string[], cwd: string): string | null {
  try {
    return (
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 15_000,
        windowsHide: true
      }).trim() || null
    );
  } catch {
    return null;
  }
}

export function observeRepoForLiveSession(repo: HarnessRepo): LiveRepoObservation | null {
  const progress = readJsonSafe<{
    current_sprint?: string | null;
    autonomy?: { last_halt?: { condition?: string | null; detail?: string | null } | null };
    pending_gate?: { id?: string | null; kind?: string | null; detail?: string | null; decision?: unknown } | null;
    features?: Array<{ id?: unknown; status?: unknown; title?: unknown }>;
  }>(join(repo.path, "progress.json"));
  if (!progress) return null;

  const featuresFile = readJsonSafe<{
    features?: Array<{ id?: unknown; status?: unknown; title?: unknown }>;
  }>(join(repo.path, "features.json"));

  const rawFeatures = Array.isArray(featuresFile?.features)
    ? featuresFile.features
    : Array.isArray(progress.features)
      ? progress.features
      : [];

  const features: LiveRepoObservation["features"] = [];
  for (const item of rawFeatures) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.id !== "string" || typeof item.status !== "string") continue;
    features.push({
      id: item.id,
      status: item.status,
      title: typeof item.title === "string" ? item.title : null
    });
  }

  const headSha = gitSafe(["rev-parse", "HEAD"], repo.path);
  const headSubject = headSha ? gitSafe(["log", "-1", "--format=%s", "HEAD"], repo.path) : null;
  const gate = progress.pending_gate && !progress.pending_gate.decision ? progress.pending_gate : null;

  return {
    repoKey: repo.repoKey,
    name: repo.name,
    batch: typeof progress.current_sprint === "string" ? progress.current_sprint : null,
    headSha,
    headSubject,
    gateId: gate && typeof gate.id === "string" ? gate.id : null,
    gateKind: gate && typeof gate.kind === "string" ? gate.kind : null,
    gateDetail: gate && typeof gate.detail === "string" ? gate.detail : null,
    haltCondition:
      typeof progress.autonomy?.last_halt?.condition === "string"
        ? progress.autonomy.last_halt.condition
        : null,
    haltDetail:
      typeof progress.autonomy?.last_halt?.detail === "string"
        ? progress.autonomy.last_halt.detail
        : null,
    features
  };
}

export type LiveSessionDeps = {
  discoverRepos?: (config: TokenizerConfig) => HarnessRepo[];
  observeRepo?: (repo: HarnessRepo) => LiveRepoObservation | null;
  readCreds?: () => { deviceToken: string };
  readState?: () => TokenizerState;
  updateState?: (patch: Record<string, unknown>) => void;
  fetchFn?: typeof agentFetch;
  now?: () => Date;
};

/**
 * Step 4 of `runHarnessSync`: opt-in structured live session event reporting.
 * Strictly no-op (zero disk/network I/O beyond config check) when `liveSession.enabled`
 * is absent or false. Errors / 404 degrade softly into `live_session` issues.
 */
export async function reportHarnessLiveSession(
  config: TokenizerConfig,
  deps: LiveSessionDeps = {}
): Promise<LiveSessionReportResult> {
  if (config.liveSession?.enabled !== true) {
    return { sentProjects: 0, sentEvents: 0, skippedLive: [], issues: [] };
  }

  const discover = deps.discoverRepos ?? discoverHarnessRepos;
  const observe = deps.observeRepo ?? observeRepoForLiveSession;
  const readCreds = deps.readCreds ?? readCredentials;
  const getState = deps.readState ?? readState;
  const patchState = deps.updateState ?? ((patch: Record<string, unknown>) => updateState(patch));
  const postFetch = deps.fetchFn ?? agentFetch;
  const now = (deps.now ?? (() => new Date()))();

  const repos = discover(config)
    .filter((repo) => isLiveSessionEnabledForRepo(config, repo))
    .slice(0, MAX_LIVE_PROJECTS_PER_BATCH);

  if (repos.length === 0) {
    return { sentProjects: 0, sentEvents: 0, skippedLive: [], issues: [] };
  }

  const state = getState();
  const cursors = readLiveSessionCursors(state);
  const nextCursors: Record<string, HarnessLiveCursor> = { ...cursors };
  const batches: HarnessLiveProjectBatch[] = [];
  const skippedLive: string[] = [];

  for (const repo of repos) {
    const observation = observe(repo);
    if (!observation) {
      skippedLive.push(`${repo.name}: missing progress.json`);
      continue;
    }
    const prev = cursors[repo.repoKey] ?? null;
    const { events, nextCursor } = diffHarnessLiveEvents(prev, observation, now);
    nextCursors[repo.repoKey] = nextCursor;
    batches.push({ repoKey: repo.repoKey, events });
  }

  if (batches.length === 0) {
    return { sentProjects: 0, sentEvents: 0, skippedLive, issues: [] };
  }

  const totalEvents = batches.reduce((sum, item) => sum + item.events.length, 0);
  const { deviceToken } = readCreds();
  const baseUrl = config.serverUrl.replace(/\/+$/, "");

  try {
    const response = await postFetch(`${baseUrl}/api/harness/session-events`, {
      method: "POST",
      headers: harnessAgentHeaders(deviceToken, true),
      body: JSON.stringify({ projects: batches }),
      signal: AbortSignal.timeout(LIVE_REQUEST_TIMEOUT_MS)
    });

    if (!response.ok) {
      const err = await requestError(response);
      return {
        sentProjects: 0,
        sentEvents: 0,
        skippedLive: [`live_session: ${err.code}`],
        issues: [issueFromError("live_session", null, err)].slice(0, HARNESS_SYNC_ISSUE_LIMIT)
      };
    }

    patchState({ liveSessionCursors: nextCursors });
    return {
      sentProjects: batches.length,
      sentEvents: totalEvents,
      skippedLive,
      issues: []
    };
  } catch (error) {
    const issue = issueFromError("live_session", null, error);
    return {
      sentProjects: 0,
      sentEvents: 0,
      skippedLive: [`live_session: ${issue.code}`],
      issues: [issue]
    };
  }
}
