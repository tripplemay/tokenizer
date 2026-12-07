import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathCacheKey } from "@/shared/path";
import { writeFileAtomic } from "@/cli/atomic-file";
import type { CodexUsageCounters } from "@/shared/codex-usage";

export const cursorPath = join(homedir(), ".tokenizer", "cursor.json");

export type ClaudeOpenGroupMeta = {
  firstRef: string;
  timestamp: string | null;
  cwd: string | null;
  sessionId: string | null;
  blockFallbackFrom: string | null;
  blockFallbackTo: string | null;
};

export type FileFingerprint = {
  mtimeMs: number;
  size: number;
  lineCount?: number;
  headHash?: string;
  lastModel?: string | null;
  codexMeta?: {
    sessionId: string | null;
    workspacePath: string | null;
    model: string | null;
  };
  claudeOpenGroups?: Record<string, ClaudeOpenGroupMeta>;
  aiderMeta?: {
    sessionTimestamp: string | null;
    model: string | null;
  };
};

export type FileFingerprintExtra = Partial<Omit<FileFingerprint, "mtimeMs" | "size">>;

export type ParserCursor = {
  // Per-file (mtime, size) fingerprint. If the fingerprint matches what we
  // last saw, the parser can skip the file entirely. Append-only JSONL parsers
  // re-read a grown file for context but emit only rows beyond the saved size;
  // rewritten files are replayed from byte zero.
  files: Record<string, FileFingerprint>;
  // OpenCode keeps usage in SQLite. We track the highest emitted message
  // update timestamp (coalesce(nullif(time_updated, 0), time_created)) plus
  // the message IDs already emitted at that exact millisecond so ">=" queries
  // never drop in-flight streaming updates or same-millisecond messages.
  // Legacy cursors only populated opencodeLastTimeCreated.
  opencodeLastTimeCreated: number;
  opencodeLastTimeUpdated?: number;
  opencodeSeenIdsAtWatermark?: string[];
  // Generation of the Claude JSONL parser that recorded the fingerprints.
  // When the parser's extraction semantics change (e.g. the v2 keep-last +
  // fallback-expansion fix), parseClaudeUsage drops the stale claude
  // fingerprints once so history gets re-parsed and corrected server-side.
  // 0 = written before versioning existed.
  claudeParserVersion: number;
  codexHighWater?: Record<string, CodexUsageCounters>;
};

function sanitizeCodexCounters(raw: unknown): CodexUsageCounters | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const fields = [
    "inputTokens",
    "cachedInputTokens",
    "cacheWriteTokens",
    "outputTokens",
    "reasoningOutputTokens",
    "totalTokens"
  ] as const;
  const out = {} as CodexUsageCounters;
  for (const field of fields) {
    const val = r[field];
    if (typeof val !== "number" || !Number.isSafeInteger(val) || val < 0) return null;
    out[field] = val;
  }
  return out;
}

function sanitizeCodexHighWater(raw: unknown): Record<string, CodexUsageCounters> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const result: Record<string, CodexUsageCounters> = {};
  let count = 0;
  for (const [sessionId, counters] of Object.entries(raw as Record<string, unknown>)) {
    if (!sessionId) continue;
    const valid = sanitizeCodexCounters(counters);
    if (valid) {
      result[sessionId] = valid;
      count += 1;
    }
  }
  return count > 0 ? result : undefined;
}

export function emptyCursor(): ParserCursor {
  return { files: {}, opencodeLastTimeCreated: 0, claudeParserVersion: 0 };
}

export function readCursor(): ParserCursor {
  if (!existsSync(cursorPath)) return emptyCursor();
  try {
    const parsed = JSON.parse(readFileSync(cursorPath, "utf8")) as Partial<ParserCursor>;
    const cursor: ParserCursor = {
      files: parsed.files ?? {},
      opencodeLastTimeCreated: parsed.opencodeLastTimeCreated ?? 0,
      claudeParserVersion: parsed.claudeParserVersion ?? 0
    };
    if (typeof parsed.opencodeLastTimeUpdated === "number" && Number.isFinite(parsed.opencodeLastTimeUpdated)) {
      cursor.opencodeLastTimeUpdated = parsed.opencodeLastTimeUpdated;
    }
    if (Array.isArray(parsed.opencodeSeenIdsAtWatermark)) {
      cursor.opencodeSeenIdsAtWatermark = parsed.opencodeSeenIdsAtWatermark.filter(
        (id): id is string => typeof id === "string"
      );
    }
    const sanitizedHighWater = sanitizeCodexHighWater(parsed.codexHighWater);
    if (sanitizedHighWater) {
      cursor.codexHighWater = sanitizedHighWater;
    }
    return cursor;
  } catch {
    return emptyCursor();
  }
}

export function writeCursor(cursor: ParserCursor) {
  writeFileAtomic(cursorPath, `${JSON.stringify(cursor, null, 2)}\n`);
}

export function shouldSkipFile(path: string, cursor: ParserCursor): boolean {
  // Keyed by canonical form, not the raw string: NTFS resolves "C:\P\a" and
  // "c:\p\a" to one file, and keying on exact case would re-parse it and
  // re-emit every event. Identity on POSIX, so existing cursors still hit.
  const prev = cursor.files[pathCacheKey(path)];
  if (!prev) return false;
  try {
    const stat = statSync(path);
    return stat.mtimeMs === prev.mtimeMs && stat.size === prev.size;
  } catch {
    return false;
  }
}

// Codex, Claude project, and Kimi wire JSONL files are append-only. Some host
// tools touch their mtime without changing content; for these logs, equal byte
// size means there is no new complete or partial data to inspect.
export function shouldSkipAppendOnlyFile(path: string, cursor: ParserCursor): boolean {
  const prev = cursor.files[pathCacheKey(path)];
  if (!prev) return false;
  try {
    return statSync(path).size === prev.size;
  } catch {
    return false;
  }
}

// For append-only logs, return the byte offset already covered by the cursor.
// A shrink is replayed from byte zero. Callers still scan the prefix when they
// need session context; this offset only gates event emission.
export function appendStartOffset(path: string, cursor: ParserCursor): number {
  const prev = cursor.files[pathCacheKey(path)];
  if (!prev) return 0;
  try {
    return statSync(path).size > prev.size ? prev.size : 0;
  } catch {
    return 0;
  }
}

export function recordFile(
  path: string,
  cursor: ParserCursor,
  parsedSize?: number,
  extra?: FileFingerprintExtra
): void {
  try {
    const stat = statSync(path);
    // JSONL files may grow between readFileSync/stream and this stat. Never advance
    // the cursor past bytes the parser actually inspected.
    const entry: FileFingerprint = { mtimeMs: stat.mtimeMs, size: parsedSize ?? stat.size };
    if (extra) {
      if (typeof extra.lineCount === "number" && Number.isSafeInteger(extra.lineCount) && extra.lineCount >= 0) {
        entry.lineCount = extra.lineCount;
      }
      if (typeof extra.headHash === "string" && extra.headHash) entry.headHash = extra.headHash;
      if (extra.lastModel !== undefined) entry.lastModel = extra.lastModel;
      if (extra.codexMeta) entry.codexMeta = { ...extra.codexMeta };
      if (extra.claudeOpenGroups && Object.keys(extra.claudeOpenGroups).length > 0) {
        const clonedGroups: Record<string, ClaudeOpenGroupMeta> = {};
        for (const [k, v] of Object.entries(extra.claudeOpenGroups)) {
          clonedGroups[k] = { ...v };
        }
        entry.claudeOpenGroups = clonedGroups;
      }
      if (extra.aiderMeta) entry.aiderMeta = { ...extra.aiderMeta };
    }
    cursor.files[pathCacheKey(path)] = entry;
  } catch {
    /* file vanished — leave cursor as-is */
  }
}

export function cloneCursor(cursor: ParserCursor): ParserCursor {
  const files: Record<string, FileFingerprint> = {};
  for (const [k, v] of Object.entries(cursor.files)) {
    files[k] = {
      ...v,
      ...(v.codexMeta ? { codexMeta: { ...v.codexMeta } } : {}),
      ...(v.aiderMeta ? { aiderMeta: { ...v.aiderMeta } } : {}),
      ...(v.claudeOpenGroups
        ? {
            claudeOpenGroups: Object.fromEntries(
              Object.entries(v.claudeOpenGroups).map(([gk, gv]) => [gk, { ...gv }])
            )
          }
        : {})
    };
  }
  const cloned: ParserCursor = {
    files,
    opencodeLastTimeCreated: cursor.opencodeLastTimeCreated,
    claudeParserVersion: cursor.claudeParserVersion
  };
  if (typeof cursor.opencodeLastTimeUpdated === "number") {
    cloned.opencodeLastTimeUpdated = cursor.opencodeLastTimeUpdated;
  }
  if (Array.isArray(cursor.opencodeSeenIdsAtWatermark)) {
    cloned.opencodeSeenIdsAtWatermark = [...cursor.opencodeSeenIdsAtWatermark];
  }
  if (cursor.codexHighWater) {
    cloned.codexHighWater = Object.fromEntries(
      Object.entries(cursor.codexHighWater).map(([k, v]) => [k, { ...v }])
    );
  }
  return cloned;
}
