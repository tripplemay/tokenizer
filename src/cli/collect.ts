import { homedir } from "node:os";
import { parseClaudeUsage } from "@/parsers/claude";
import { parseCodexUsage } from "@/parsers/codex";
import { parseOpenCodeUsage } from "@/parsers/opencode";
import { parseAiderUsage } from "@/parsers/aider";
import { parseKimiCodeUsage } from "@/parsers/kimicode";
import { parseAntigravityUsage } from "@/parsers/antigravity";
import { parseGrokBuildUsage } from "@/parsers/grok-build";
import { parseCursorUsage } from "@/parsers/cursor";
import { UsageEventInput } from "@/shared/usage";
import { TokenizerConfig } from "./config";
import { ParserCursor } from "./cursor";
import { enrichEventsWithGit } from "./git";
import {
  ackQueueBatchLocked,
  compactSyncedQueueLocked,
  dedupeQueueEvents,
  enqueueQueueEventsLocked,
  queueEventSignature,
  REAL_QUEUE_FN,
  writeQueueLocked
} from "./queue-ack";

// `cursor` is optional. When supplied, parsers will skip files whose fingerprint
// is unchanged and (for OpenCode) restrict the SQL query to rows newer than
// the cutoff. Parsers mutate the cursor in-place; the caller persists it only
// after the collected events are safely present in the durable upload queue.
export function collectEvents(config: TokenizerConfig, cursor?: ParserCursor) {
  const parserConfig = { homeDir: homedir(), projectRoots: config.projectRoots, cursor };
  const warnings: string[] = [];
  const events: UsageEventInput[] = [];

  if (config.sources.claude) {
    const result = parseClaudeUsage(parserConfig);
    events.push(...result.events);
    warnings.push(...result.warnings);
  }
  if (config.sources.codex) {
    const result = parseCodexUsage(parserConfig);
    events.push(...result.events);
    warnings.push(...result.warnings);
  }
  if (config.sources.opencode) {
    const result = parseOpenCodeUsage(parserConfig);
    events.push(...result.events);
    warnings.push(...result.warnings);
  }
  if (config.sources.aider) {
    const result = parseAiderUsage(parserConfig);
    events.push(...result.events);
    warnings.push(...result.warnings);
  }
  if (config.sources.kimicode) {
    const result = parseKimiCodeUsage(parserConfig);
    events.push(...result.events);
    warnings.push(...result.warnings);
  }
  if (config.sources.antigravity) {
    const result = parseAntigravityUsage(parserConfig);
    events.push(...result.events);
    warnings.push(...result.warnings);
  }
  if (config.sources.grokBuild) {
    const result = parseGrokBuildUsage(parserConfig);
    events.push(...result.events);
    warnings.push(...result.warnings);
  }
  if (config.sources.cursor) {
    const result = parseCursorUsage(parserConfig);
    events.push(...result.events);
    warnings.push(...result.warnings);
  }

  return { events: enrichEventsWithGit(events), warnings };
}

export { queueEventSignature };

// Truncating write: callers are expected to pass the full deduped set they want
// persisted. Locked with queue.jsonl and clears any stale ack sidecar.
export function writeQueue(events: UsageEventInput[]) {
  writeQueueLocked(events);
}
Object.defineProperty(writeQueue, REAL_QUEUE_FN, { value: true });

export function enqueueQueueEvents(newEvents: UsageEventInput[]): UsageEventInput[] {
  return enqueueQueueEventsLocked(newEvents);
}

export function ackQueueBatch(batch: UsageEventInput[]): void {
  ackQueueBatchLocked(batch);
}

export function compactSyncedQueue(syncedEvents: UsageEventInput[]): UsageEventInput[] {
  return compactSyncedQueueLocked(syncedEvents);
}

export function dedupeBySourceEventId(events: UsageEventInput[]): UsageEventInput[] {
  return dedupeQueueEvents(events);
}
