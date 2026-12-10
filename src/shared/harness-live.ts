import { MIN_LIVE_SESSION_AGENT_FEATURE_VERSION } from "./agent-feature-version";
import { HARNESS_SYNC_STALE_MS } from "./harness-health";

export const HARNESS_LIVE_EVENT_KINDS = [
  "feature_status_change",
  "gate_raised",
  "gate_cleared",
  "head_advance",
  "autonomy_halt",
  "batch_change",
] as const;

export type HarnessLiveEventKind = (typeof HARNESS_LIVE_EVENT_KINDS)[number];
export type HarnessLiveTimelineKind = HarnessLiveEventKind | "status_change";

export const MAX_LIVE_PROJECTS_PER_BATCH = 50;
export const MAX_LIVE_EVENTS_PER_PROJECT = 20;
export const MAX_LIVE_RING_BUFFER = 200;
export const LIVE_RETENTION_DAYS = 14;
export const MAX_LIVE_VALUE_LENGTH = 64;
export const MAX_LIVE_DETAIL_LENGTH = 256;
export const LIVE_SESSION_ACTIVE_MS = HARNESS_SYNC_STALE_MS;

const LIVE_RAW_CHANNEL_PATTERN =
  /(?:^|[^A-Za-z0-9_])(?:prompt|stdout|stderr|logs?|env(?:ironment)?|worktrees?|source)\s*[:=]/i;
const LIVE_CREDENTIAL_PATTERN =
  /-----BEGIN [^-]*PRIVATE KEY-----|\b(?:Bearer|Basic)\s+\S+|(?:api[_-]?key|(?:(?:access|auth|refresh|id)[_-]?)?token|auth(?:orization)?|password|passwd|secrets?|credentials?|client[_-]?secret)\s*[:=]\s*\S+|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16}|sk-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/i;
const LIVE_PATH_PATTERN =
  /(?:^|[^A-Za-z0-9_/])\/[^\s,;)\]}"']*|\b[A-Za-z]:[\\/][^\s]*|(?:^|[^A-Za-z0-9_\\])\\\\[^\\\s]+\\[^\\\s]+|\bfile:\/\//i;

export type HarnessLiveEventInput = {
  seq: number;
  kind: HarnessLiveEventKind;
  batch?: string | null;
  feature?: string | null;
  fromValue?: string | null;
  toValue?: string | null;
  detail?: string | null;
  occurredAt: string;
};

export type HarnessLiveProjectBatch = {
  repoKey: string;
  events: HarnessLiveEventInput[];
};

export type HarnessLiveSessionStateKind =
  | "upgrade_required"
  | "not_enabled"
  | "live"
  | "idle";

export type LiveTimelineSessionEvent = {
  id: string;
  seq: bigint | number;
  kind: string;
  batch: string | null;
  feature: string | null;
  fromValue: string | null;
  toValue: string | null;
  detail: string | null;
  occurredAt: Date | string;
};

export type LiveTimelineTransition = {
  id: string;
  fromStatus: string | null;
  toStatus: string;
  fromBatch: string | null;
  toBatch: string | null;
  fixRounds: number;
  headSha: string | null;
  observedAt: Date | string;
};

export type LiveTimelineSteeringDirective = {
  id: string;
  directiveId: string;
  kind: string;
  targetBatch: string | null;
  reason: string;
  status: string;
  issuedBy: string;
  issuedAt: Date | string;
  expiresAt: Date | string;
};

export type LiveTimelineEntry = {
  id: string;
  source: "session" | "transition" | "steering";
  kind: string;
  batch: string | null;
  feature: string | null;
  fromValue: string | null;
  toValue: string | null;
  detail: string | null;
  occurredAt: Date;
};

export function containsSensitiveLiveText(value: string): boolean {
  return (
    value.includes("\n") ||
    value.includes("\r") ||
    value.includes("\u0000") ||
    LIVE_RAW_CHANNEL_PATTERN.test(value) ||
    LIVE_CREDENTIAL_PATTERN.test(value) ||
    LIVE_PATH_PATTERN.test(value)
  );
}

/**
 * Sanitize optional bounded metadata strings (commit subjects, feature titles,
 * gate summaries, halt details) before sending to /api/harness/session-events.
 * Rejects newlines, raw channel prefixes, credentials, and filesystem paths by
 * scrubbing the field to `null` rather than failing the whole event batch.
 */
export function sanitizeLiveBoundedText(
  value: unknown,
  maxLength: number,
): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || containsSensitiveLiveText(value)) return null;
  const truncated = trimmed.slice(0, maxLength).trim();
  return truncated || null;
}

export function sanitizeLiveEventDetail(value: unknown): string | null {
  return sanitizeLiveBoundedText(value, MAX_LIVE_DETAIL_LENGTH);
}

export function sanitizeLiveEventValue(value: unknown): string | null {
  return sanitizeLiveBoundedText(value, MAX_LIVE_VALUE_LENGTH);
}

function toValidDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isFinite(d.getTime()) ? d : null;
}

/**
 * Distinguish four UI states cleanly:
 * - `upgrade_required`: agentFeatureVersion is missing or < 10
 * - `not_enabled`: capability >= 10, but no live-session heartbeat received yet
 * - `live`: latest liveSessionAt is within the 3-minute freshness window
 * - `idle`: liveSessionAt exists but is older than 3 minutes
 */
export function classifyLiveSessionState(input: {
  agentFeatureVersion: number | null | undefined;
  liveSessionAt: Date | string | null | undefined;
  nowMs: number;
}): HarnessLiveSessionStateKind {
  const fv = input.agentFeatureVersion;
  if (
    typeof fv !== "number" ||
    !Number.isSafeInteger(fv) ||
    fv < MIN_LIVE_SESSION_AGENT_FEATURE_VERSION
  ) {
    return "upgrade_required";
  }
  const latest = toValidDate(input.liveSessionAt);
  if (!latest) return "not_enabled";
  return input.nowMs - latest.getTime() <= LIVE_SESSION_ACTIVE_MS ? "live" : "idle";
}

/**
 * Merge HarnessSessionEvent (6 non-status kinds) and HarnessTransition
 * (`status_change`) into one descending chronological timeline without
 * double-storing status transitions across two tables.
 */
export function mergeLiveTimeline(
  sessionEvents: readonly LiveTimelineSessionEvent[],
  transitions: readonly LiveTimelineTransition[],
  limitOrDirectives: number | readonly LiveTimelineSteeringDirective[] = 100,
  maybeSteeringDirectives: readonly LiveTimelineSteeringDirective[] = [],
): LiveTimelineEntry[] {
  const limit = typeof limitOrDirectives === "number" ? limitOrDirectives : 100;
  const steeringDirectives = typeof limitOrDirectives === "number"
    ? maybeSteeringDirectives
    : limitOrDirectives;
  const combined: Array<LiveTimelineEntry & { tieOrder: number; seqSort: number }> = [];

  for (const ev of sessionEvents) {
    const dt = toValidDate(ev.occurredAt);
    if (!dt) continue;
    const seqSort = typeof ev.seq === "bigint" ? Number(ev.seq) : ev.seq;
    combined.push({
      id: `session:${ev.id}`,
      source: "session",
      kind: ev.kind,
      batch: ev.batch,
      feature: ev.feature,
      fromValue: ev.fromValue,
      toValue: ev.toValue,
      detail: ev.detail,
      occurredAt: dt,
      tieOrder: 1,
      seqSort: Number.isFinite(seqSort) ? seqSort : 0,
    });
  }

  for (const tr of transitions) {
    const dt = toValidDate(tr.observedAt);
    if (!dt) continue;
    combined.push({
      id: `transition:${tr.id}`,
      source: "transition",
      kind: "status_change",
      batch: tr.toBatch ?? tr.fromBatch,
      feature: null,
      fromValue: tr.fromStatus,
      toValue: tr.toStatus,
      detail: tr.headSha ? tr.headSha.slice(0, 12) : null,
      occurredAt: dt,
      tieOrder: 0,
      seqSort: 0,
    });
  }

  for (const dir of steeringDirectives) {
    const dt = toValidDate(dir.issuedAt);
    if (!dt) continue;
    combined.push({
      id: `steering:${dir.id}`,
      source: "steering",
      kind: "steering_directive",
      batch: dir.targetBatch,
      feature: null,
      fromValue: dir.kind,
      toValue: dir.status,
      detail: sanitizeLiveEventDetail(dir.reason),
      occurredAt: dt,
      tieOrder: 2,
      seqSort: 0,
    });
  }

  combined.sort((a, b) => {
    const timeDiff = b.occurredAt.getTime() - a.occurredAt.getTime();
    if (timeDiff !== 0) return timeDiff;
    if (a.tieOrder !== b.tieOrder) return b.tieOrder - a.tieOrder;
    if (a.seqSort !== b.seqSort) return b.seqSort - a.seqSort;
    return b.id.localeCompare(a.id);
  });

  return combined.slice(0, limit).map(({ tieOrder: _t, seqSort: _s, ...entry }) => entry);
}
