import { existsSync, mkdirSync, readFileSync, rmSync, appendFileSync } from "node:fs";
import { dirname } from "node:path";
import { withFileLock, writeFileAtomic } from "@/cli/atomic-file";
import { UsageEventInput } from "@/shared/usage";
import { queueAckPath, queuePath } from "./config";

export const REAL_QUEUE_FN = Symbol.for("@tokenizer/real-queue-fn");
export const QUEUE_INLINE_COMPACT_MAX_EVENTS = 25;

export function queueEventSignature(event: Pick<UsageEventInput, "source" | "sourceEventId">): string {
  return `${event.source}\0${event.sourceEventId}`;
}

export function dedupeQueueEvents(events: UsageEventInput[]): UsageEventInput[] {
  const map = new Map<string, UsageEventInput>();
  for (const event of events) {
    map.set(`${event.source}:${event.sourceEventId}`, event);
  }
  return Array.from(map.values());
}

export function readAckedSignatures(ackFile: string = queueAckPath): Set<string> {
  const acked = new Set<string>();
  if (!existsSync(ackFile)) return acked;
  try {
    const raw = readFileSync(ackFile, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (typeof parsed === "string" && parsed) acked.add(parsed);
      } catch {
        // Ignore malformed ack lines; compaction reconciles from queue.jsonl.
      }
    }
  } catch {
    // Missing or temporarily unreadable ack sidecar treated as empty.
  }
  return acked;
}

export function readQueueRaw(queueFile: string = queuePath): UsageEventInput[] {
  if (!existsSync(queueFile)) return [];
  const raw = readFileSync(queueFile, "utf8");
  const events: UsageEventInput[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as UsageEventInput);
    } catch {
      // Skip malformed line.
    }
  }
  return events;
}

export function readUnackedQueue(queueFile: string = queuePath, ackFile: string = queueAckPath): UsageEventInput[] {
  const raw = readQueueRaw(queueFile);
  if (raw.length === 0) return [];
  const acked = readAckedSignatures(ackFile);
  if (acked.size === 0) return raw;
  return raw.filter((event) => !acked.has(queueEventSignature(event)));
}

function serializeQueue(events: UsageEventInput[]): string {
  return events.length ? `${events.map((event) => JSON.stringify(event)).join("\n")}\n` : "";
}

export function writeQueueLocked(
  events: UsageEventInput[],
  queueFile: string = queuePath,
  ackFile: string = queueAckPath
): void {
  withFileLock(queueFile, () => {
    writeFileAtomic(queueFile, serializeQueue(events));
    rmSync(ackFile, { force: true });
  });
}

export function enqueueQueueEventsLocked(
  newEvents: UsageEventInput[],
  queueFile: string = queuePath,
  ackFile: string = queueAckPath
): UsageEventInput[] {
  return withFileLock(queueFile, () => {
    const existing = readUnackedQueue(queueFile, ackFile);
    const merged = dedupeQueueEvents([...existing, ...newEvents]);
    writeFileAtomic(queueFile, serializeQueue(merged));
    rmSync(ackFile, { force: true });
    return merged;
  });
}

export function ackQueueBatchLocked(
  batch: UsageEventInput[],
  queueFile: string = queuePath,
  ackFile: string = queueAckPath
): void {
  if (batch.length === 0) return;
  withFileLock(queueFile, () => {
    mkdirSync(dirname(ackFile), { recursive: true });
    const lines = `${batch.map((event) => JSON.stringify(queueEventSignature(event))).join("\n")}\n`;
    appendFileSync(ackFile, lines, "utf8");
  });
}

export function compactSyncedQueueLocked(
  syncedEvents: UsageEventInput[],
  preferredRemainingOrder?: UsageEventInput[],
  queueFile: string = queuePath,
  ackFile: string = queueAckPath
): UsageEventInput[] {
  return withFileLock(queueFile, () => {
    const liveQueue = readQueueRaw(queueFile);
    const acked = readAckedSignatures(ackFile);
    for (const event of syncedEvents) {
      acked.add(queueEventSignature(event));
    }
    const liveRemaining = liveQueue.filter((event) => !acked.has(queueEventSignature(event)));
    let orderedRemaining = liveRemaining;
    if (preferredRemainingOrder && preferredRemainingOrder.length > 0 && liveRemaining.length > 0) {
      const liveBySig = new Map<string, UsageEventInput>();
      for (const event of liveRemaining) {
        liveBySig.set(queueEventSignature(event), event);
      }
      const prioritized: UsageEventInput[] = [];
      const seen = new Set<string>();
      for (const preferred of preferredRemainingOrder) {
        const sig = queueEventSignature(preferred);
        const live = liveBySig.get(sig);
        if (live && !seen.has(sig)) {
          prioritized.push(live);
          seen.add(sig);
        }
      }
      for (const event of liveRemaining) {
        const sig = queueEventSignature(event);
        if (!seen.has(sig)) {
          prioritized.push(event);
        }
      }
      orderedRemaining = prioritized;
    }
    writeFileAtomic(queueFile, serializeQueue(orderedRemaining));
    rmSync(ackFile, { force: true });
    return orderedRemaining;
  });
}

export function checkpointSyncedBatchLocked(
  batch: UsageEventInput[],
  remaining: UsageEventInput[],
  syncedAccum: UsageEventInput[],
  queueFile: string = queuePath,
  ackFile: string = queueAckPath
): void {
  syncedAccum.push(...batch);
  if (remaining.length <= QUEUE_INLINE_COMPACT_MAX_EVENTS) {
    compactSyncedQueueLocked(syncedAccum, remaining, queueFile, ackFile);
  } else {
    ackQueueBatchLocked(batch, queueFile, ackFile);
  }
}

export function clearQueueLocked(queueFile: string = queuePath, ackFile: string = queueAckPath): void {
  withFileLock(queueFile, () => {
    writeFileAtomic(queueFile, "");
    rmSync(ackFile, { force: true });
  });
}
