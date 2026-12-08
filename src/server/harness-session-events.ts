import type { Prisma } from "@prisma/client";
import { normalizeHarnessRepoKey } from "@/shared/harness-mode-intent";
import {
  HARNESS_LIVE_EVENT_KINDS,
  LIVE_RETENTION_DAYS,
  MAX_LIVE_DETAIL_LENGTH,
  MAX_LIVE_EVENTS_PER_PROJECT,
  MAX_LIVE_PROJECTS_PER_BATCH,
  MAX_LIVE_RING_BUFFER,
  MAX_LIVE_VALUE_LENGTH,
  type HarnessLiveEventKind
} from "@/shared/harness-live";
import {
  boundedString,
  exactRecord,
  HarnessApiInputError,
  parseUtcDate,
  safeInteger,
  safePersistedSummary
} from "./harness-mode-intent-api";

const ALLOWED_KINDS = new Set<string>(HARNESS_LIVE_EVENT_KINDS);
const RETENTION_MS = LIVE_RETENTION_DAYS * 24 * 60 * 60 * 1000;

export type ParsedSessionEventItem = {
  seq: bigint;
  kind: HarnessLiveEventKind;
  batch: string | null;
  feature: string | null;
  fromValue: string | null;
  toValue: string | null;
  detail: string | null;
  occurredAt: Date;
};

export type ParsedSessionEventProject = {
  repoKey: string;
  events: ParsedSessionEventItem[];
};

export type ParsedSessionEventsPayload = {
  projects: ParsedSessionEventProject[];
};

export function parseSessionEventsPayload(value: unknown): ParsedSessionEventsPayload {
  const root = exactRecord(value, "request", ["projects"]);
  if (!Array.isArray(root.projects)) {
    throw new HarnessApiInputError("invalid_type", "request.projects must be an array");
  }
  if (root.projects.length > MAX_LIVE_PROJECTS_PER_BATCH) {
    throw new HarnessApiInputError(
      "array_too_long",
      `request.projects must contain at most ${MAX_LIVE_PROJECTS_PER_BATCH} projects`
    );
  }

  const projects: ParsedSessionEventProject[] = [];
  for (const rawProject of root.projects) {
    const projectObj = exactRecord(rawProject, "project", ["repoKey", "events"]);
    const rawRepoKey = boundedString(projectObj.repoKey, "project.repoKey", 512);
    const repoKey = normalizeHarnessRepoKey(rawRepoKey);
    if (!repoKey) {
      throw new HarnessApiInputError("invalid_repo_key", "project.repoKey must be a valid repository identifier");
    }
    if (!Array.isArray(projectObj.events)) {
      throw new HarnessApiInputError("invalid_type", "project.events must be an array");
    }
    if (projectObj.events.length > MAX_LIVE_EVENTS_PER_PROJECT) {
      throw new HarnessApiInputError(
        "array_too_long",
        `project.events must contain at most ${MAX_LIVE_EVENTS_PER_PROJECT} events`
      );
    }

    const events: ParsedSessionEventItem[] = [];
    for (const rawEvent of projectObj.events) {
      const evObj = exactRecord(
        rawEvent,
        "event",
        ["seq", "kind", "occurredAt"],
        ["batch", "feature", "fromValue", "toValue", "detail"]
      );
      const seqNum = safeInteger(evObj.seq, "event.seq", 1, Number.MAX_SAFE_INTEGER);
      const kind = boundedString(evObj.kind, "event.kind", 64);
      if (!ALLOWED_KINDS.has(kind)) {
        throw new HarnessApiInputError("invalid_event_kind", `event.kind ${kind} is unsupported`);
      }
      const occurredAt = parseUtcDate(evObj.occurredAt, "event.occurredAt");
      const batch = safePersistedSummary(evObj.batch, "event.batch", MAX_LIVE_VALUE_LENGTH);
      const feature = safePersistedSummary(evObj.feature, "event.feature", MAX_LIVE_VALUE_LENGTH);
      const fromValue = safePersistedSummary(evObj.fromValue, "event.fromValue", MAX_LIVE_VALUE_LENGTH);
      const toValue = safePersistedSummary(evObj.toValue, "event.toValue", MAX_LIVE_VALUE_LENGTH);
      const detail = safePersistedSummary(evObj.detail, "event.detail", MAX_LIVE_DETAIL_LENGTH);

      events.push({
        seq: BigInt(seqNum),
        kind: kind as HarnessLiveEventKind,
        batch,
        feature,
        fromValue,
        toValue,
        detail,
        occurredAt
      });
    }

    projects.push({ repoKey, events });
  }

  return { projects };
}

export async function persistHarnessSessionEvents(
  tx: Prisma.TransactionClient,
  scope: { userId: string; deviceId: string },
  payload: ParsedSessionEventsPayload,
  now: Date
): Promise<{
  acceptedProjects: number;
  skippedProjects: number;
  insertedEvents: number;
  prunedExpired: number;
  prunedOverflow: number;
}> {
  let acceptedProjects = 0;
  let skippedProjects = 0;
  let insertedEvents = 0;
  let prunedExpired = 0;
  let prunedOverflow = 0;
  const retentionCutoff = new Date(now.getTime() - RETENTION_MS);

  for (const projectInput of payload.projects) {
    const project = await tx.harnessProject.findFirst({
      where: {
        deviceId: scope.deviceId,
        userId: scope.userId,
        repoKey: projectInput.repoKey
      },
      select: { id: true }
    });

    if (!project) {
      skippedProjects += 1;
      continue;
    }

    acceptedProjects += 1;
    await tx.harnessProject.update({
      where: { id: project.id },
      data: { liveSessionAt: now }
    });

    if (projectInput.events.length === 0) continue;

    const inserted = await tx.harnessSessionEvent.createMany({
      data: projectInput.events.map((ev) => ({
        userId: scope.userId,
        harnessProjectId: project.id,
        seq: ev.seq,
        kind: ev.kind,
        batch: ev.batch,
        feature: ev.feature,
        fromValue: ev.fromValue,
        toValue: ev.toValue,
        detail: ev.detail,
        occurredAt: ev.occurredAt
      })),
      skipDuplicates: true
    });
    insertedEvents += inserted.count;

    const expired = await tx.harnessSessionEvent.deleteMany({
      where: {
        harnessProjectId: project.id,
        userId: scope.userId,
        occurredAt: { lt: retentionCutoff }
      }
    });
    prunedExpired += expired.count;

    const overflowRows = await tx.harnessSessionEvent.findMany({
      where: { harnessProjectId: project.id, userId: scope.userId },
      orderBy: [{ seq: "desc" }],
      skip: MAX_LIVE_RING_BUFFER,
      select: { id: true }
    });
    if (overflowRows.length > 0) {
      const pruned = await tx.harnessSessionEvent.deleteMany({
        where: {
          id: { in: overflowRows.map((row) => row.id) },
          userId: scope.userId
        }
      });
      prunedOverflow += pruned.count;
    }
  }

  return {
    acceptedProjects,
    skippedProjects,
    insertedEvents,
    prunedExpired,
    prunedOverflow
  };
}
