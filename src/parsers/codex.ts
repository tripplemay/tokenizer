import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { UsageEventInput } from "@/shared/usage";
import { normalizeToUtcIso } from "@/shared/timezone";
import {
  CodexUsageCounters,
  codexCanonicalSourceEventId,
  hasCodexUsage,
  maxCodexUsage,
  normalizeCodexUsage,
  positiveCodexDelta,
  readCodexTotalUsage
} from "@/shared/codex-usage";
import { findWorkspaceFromPath, inferProjectName } from "@/cli/project";
import { appendStartOffset, recordFile, shouldSkipAppendOnlyFile } from "@/cli/cursor";
import { findLineStartOffset, forEachJsonlLineFrom, forEachRawLineMatching } from "@/parsers/jsonl";
import { pathCacheKey } from "@/shared/path";
import { ParserConfig, ParserResult } from "./types";

const SESSION_META_NEEDLE = Buffer.from("session_meta");
const TURN_CONTEXT_NEEDLE = Buffer.from("turn_context");
const TOKEN_COUNT_NEEDLE = Buffer.from("token_count");
const CODEX_PREFIX_NEEDLES = [SESSION_META_NEEDLE, TURN_CONTEXT_NEEDLE, TOKEN_COUNT_NEEDLE] as const;

function walk(dir: string, files: string[] = []): string[] {
  if (!existsSync(dir)) return files;
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, name.name);
    if (name.isDirectory()) walk(full, files);
    else if (name.isFile() && name.name.endsWith(".jsonl")) files.push(full);
  }
  return files;
}

export function parseCodexUsage(config: ParserConfig): ParserResult {
  const dir = join(config.homeDir, ".codex", "sessions");
  const warnings: string[] = [];
  const events: UsageEventInput[] = [];
  if (!existsSync(dir)) return { events, warnings: [`Codex sessions directory not found: ${dir}`] };

  const highWater = new Map<string, CodexUsageCounters>(
    config.cursor?.codexHighWater ? Object.entries(config.cursor.codexHighWater) : []
  );

  for (const file of walk(dir).sort()) {
    if (config.cursor && shouldSkipAppendOnlyFile(file, config.cursor)) {
      // Legacy cursor upgrade path: backfill persisted cross-file highWater once
      // when upgrading from a cursor written before codexHighWater existed.
      if (config.cursor.codexHighWater === undefined) {
        let skippedSessionId: string | null = null;
        try {
          const size = statSync(file).size;
          forEachRawLineMatching(file, size, CODEX_PREFIX_NEEDLES, (line) => {
            if (!line.trim()) return;
            try {
              const row = JSON.parse(line) as any;
              if (row.type === "session_meta") {
                skippedSessionId = row.payload?.id ?? skippedSessionId;
                return;
              }
              if (row.type === "turn_context") {
                skippedSessionId = row.payload?.session_id ?? skippedSessionId;
                return;
              }
              if (row.type === "event_msg" && row.payload?.type === "token_count" && skippedSessionId) {
                const totalUsage = readCodexTotalUsage(row);
                if (totalUsage) {
                  const prev = highWater.get(skippedSessionId);
                  highWater.set(skippedSessionId, prev ? maxCodexUsage(prev, totalUsage) : totalUsage);
                }
              }
            } catch {
              // Ignore malformed historical line during backfill.
            }
          });
        } catch {
          // Ignore unreadable skipped file.
        }
      }
      continue;
    }

    const emitAfter = config.cursor ? appendStartOffset(file, config.cursor) : 0;
    const saved = config.cursor?.files[pathCacheKey(file)];
    let sessionId: string | null = saved?.codexMeta?.sessionId ?? null;
    let workspacePath: string | null = saved?.codexMeta?.workspacePath ?? null;
    let model: string | null = saved?.codexMeta?.model ?? null;
    const fallbackTime = statSync(file).mtime.toISOString();
    const seenFingerprints = new Set<string>();

    const effectiveStart = emitAfter > 0 ? findLineStartOffset(file, emitAfter) : 0;
    if (emitAfter > 0 && !saved?.codexMeta && effectiveStart > 0) {
      // Reconstruct session metadata, cumulative high-water, and non-total
      // fingerprints from [0, effectiveStart) without reading whole file into RAM.
      forEachRawLineMatching(file, effectiveStart, CODEX_PREFIX_NEEDLES, (line) => {
        if (!line.trim()) return;
        try {
          const row = JSON.parse(line) as any;
          if (row.type === "session_meta") {
            sessionId = row.payload?.id ?? sessionId;
            workspacePath = findWorkspaceFromPath(row.payload?.cwd, config.projectRoots) ?? workspacePath;
            model = row.payload?.model ?? model;
            return;
          }
          if (row.type === "turn_context") {
            sessionId = row.payload?.session_id ?? sessionId;
            workspacePath = findWorkspaceFromPath(row.payload?.cwd, config.projectRoots) ?? workspacePath;
            model = row.payload?.model ?? model;
            return;
          }
          if (row.type !== "event_msg" || row.payload?.type !== "token_count" || !row.payload?.info?.last_token_usage) return;
          const lastUsage = normalizeCodexUsage(row.payload.info.last_token_usage);
          const totalUsage = readCodexTotalUsage(row);
          let usage = lastUsage;
          if (totalUsage && sessionId) {
            const previous = highWater.get(sessionId);
            usage = previous ? positiveCodexDelta(totalUsage, previous) : lastUsage;
            highWater.set(sessionId, previous ? maxCodexUsage(previous, totalUsage) : totalUsage);
          }
          const totalTokens = usage.totalTokens || usage.inputTokens + usage.outputTokens;
          if (!hasCodexUsage({ ...usage, totalTokens })) return;
          if (!totalUsage) {
            const occurredAt = normalizeToUtcIso(row.timestamp) ?? fallbackTime;
            const fingerprint = `${occurredAt}:${model ?? ""}:${usage.inputTokens}:${usage.outputTokens}:${usage.cachedInputTokens}:${usage.cacheWriteTokens}:${usage.reasoningOutputTokens}:${totalTokens}`;
            seenFingerprints.add(fingerprint);
          }
        } catch {
          // Ignore malformed prefix lines.
        }
      });
    }

    const startLineNumber =
      emitAfter > 0 && saved?.lineCount !== undefined && effectiveStart === emitAfter
        ? saved.lineCount + 1
        : undefined;

    const streamResult = forEachJsonlLineFrom(
      file,
      emitAfter,
      ({ text: line, endOffset, getLineNumber }) => {
        if (!line.trim()) return;
        try {
          const row = JSON.parse(line) as any;
          if (row.type === "session_meta") {
            sessionId = row.payload?.id ?? sessionId;
            workspacePath = findWorkspaceFromPath(row.payload?.cwd, config.projectRoots) ?? workspacePath;
            model = row.payload?.model ?? model;
            return;
          }
          if (row.type === "turn_context") {
            sessionId = row.payload?.session_id ?? sessionId;
            workspacePath = findWorkspaceFromPath(row.payload?.cwd, config.projectRoots) ?? workspacePath;
            model = row.payload?.model ?? model;
            return;
          }
          if (row.type !== "event_msg" || row.payload?.type !== "token_count" || !row.payload?.info?.last_token_usage) return;

          const lastUsage = normalizeCodexUsage(row.payload.info.last_token_usage);
          const totalUsage = readCodexTotalUsage(row);
          let usage = lastUsage;
          if (totalUsage && sessionId) {
            const previous = highWater.get(sessionId);
            usage = previous ? positiveCodexDelta(totalUsage, previous) : lastUsage;
            highWater.set(sessionId, previous ? maxCodexUsage(previous, totalUsage) : totalUsage);
          }
          const totalTokens = usage.totalTokens || usage.inputTokens + usage.outputTokens;
          if (!hasCodexUsage({ ...usage, totalTokens })) return;

          const occurredAt = normalizeToUtcIso(row.timestamp) ?? fallbackTime;
          const canonicalId = codexCanonicalSourceEventId(sessionId, row, "");
          const sourceEventId = canonicalId || `codex:${file}:${getLineNumber()}:${occurredAt}`;
          if (!totalUsage) {
            const fingerprint = `${occurredAt}:${model ?? ""}:${usage.inputTokens}:${usage.outputTokens}:${usage.cachedInputTokens}:${usage.cacheWriteTokens}:${usage.reasoningOutputTokens}:${totalTokens}`;
            if (seenFingerprints.has(fingerprint)) return;
            seenFingerprints.add(fingerprint);
          }

          if (endOffset <= emitAfter) return;

          events.push({
            source: "codex",
            sourceEventId,
            projectName: inferProjectName(workspacePath),
            sessionId,
            workspacePath,
            model,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cachedInputTokens: usage.cachedInputTokens,
            cacheWriteTokens: usage.cacheWriteTokens,
            reasoningOutputTokens: usage.reasoningOutputTokens,
            totalTokens,
            occurredAt,
            rawJson: row
          });
        } catch (error) {
          warnings.push(`Failed to parse Codex ${file}:${getLineNumber()}: ${(error as Error).message}`);
        }
      },
      { startLineNumber }
    );
    if (config.cursor) {
      recordFile(file, config.cursor, streamResult.byteLength, {
        codexMeta: { sessionId, workspacePath, model },
        ...(streamResult.lineCount !== undefined ? { lineCount: streamResult.lineCount } : {})
      });
    }
  }

  if (config.cursor) {
    config.cursor.codexHighWater = Object.fromEntries(highWater.entries());
  }

  return { events, warnings };
}
