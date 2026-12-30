import Database from "better-sqlite3";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { appendStartOffset, recordFile, shouldSkipAppendOnlyFile } from "@/cli/cursor";
import { findWorkspaceFromPath, inferProjectName } from "@/cli/project";
import { findLineStartOffset, forEachJsonlLineFrom, scanRawLinesBackward } from "@/parsers/jsonl";
import { isPathUnder, pathCacheKey } from "@/shared/path";
import { normalizeTokenCount, UsageEventInput } from "@/shared/usage";
import { parseExplicitOffsetTimestamp } from "@/shared/timezone";
import { ParserConfig, ParserResult } from "./types";

const ANTIGRAVITY_SURFACES = [
  { segments: [".gemini", "antigravity-cli"], surface: "cli" },
  { segments: [".gemini", "antigravity"], surface: "app" },
  { segments: [".gemini", "antigravity-ide"], surface: "ide" },
] as const;

export type AntigravitySurface = (typeof ANTIGRAVITY_SURFACES)[number]["surface"];

type TranscriptTarget = {
  surface: AntigravitySurface;
  surfaceRoot: string;
  conversationId: string;
  file: string;
};

type TranscriptRow = {
  type?: unknown;
  status?: unknown;
  source?: unknown;
  step_index?: unknown;
  model?: unknown;
  input_tokens?: unknown;
  cache_read_tokens?: unknown;
  cache_write_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  output_tokens?: unknown;
  created_at?: unknown;
};

function surfaceRoots(homeDir: string): Array<{ surface: AntigravitySurface; root: string }> {
  return ANTIGRAVITY_SURFACES.map(({ segments, surface }) => ({
    surface,
    root: join(homeDir, ...segments),
  }));
}

function cleanString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function decodeWorkspaceUri(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith("file://")) return trimmed;
  try {
    return fileURLToPath(trimmed);
  } catch {
    return null;
  }
}

function parseWorkspaceUris(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  } catch {
    return [];
  }
}

function loadWorkspaceMap(homeDir: string, warnings: string[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const { root } of surfaceRoots(homeDir)) {
    const dbPath = join(root, "conversation_summaries.db");
    if (!existsSync(dbPath)) continue;
    let db: Database.Database | null = null;
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true });
      const table = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?")
        .get("table", "conversation_summaries");
      if (!table) continue;
      const rows = db
        .prepare("SELECT conversation_id, workspace_uris FROM conversation_summaries")
        .all() as Array<{ conversation_id?: unknown; workspace_uris?: unknown }>;
      for (const row of rows) {
        const id = cleanString(row.conversation_id);
        if (!id || map.has(id)) continue;
        const uris = parseWorkspaceUris(row.workspace_uris);
        if (uris.length > 0) map.set(id, uris);
      }
    } catch (error) {
      warnings.push(`Failed to read Antigravity workspace index ${dbPath}: ${(error as Error).message}`);
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors on readonly connection.
      }
    }
  }
  return map;
}

export function resolveAntigravityWorkspacePath(
  uris: string[] | undefined,
  projectRoots: string[]
): string | null {
  if (!uris || uris.length === 0) return null;
  const decoded = uris.map(decodeWorkspaceUri).filter((value): value is string => value != null);
  if (decoded.length === 0) return null;

  for (const candidate of decoded) {
    const resolved = findWorkspaceFromPath(candidate, projectRoots);
    if (!resolved) continue;
    const isGitRepo = existsSync(join(resolved, ".git"));
    const isUnderProjectRoot = projectRoots.some((root) => resolved !== root && isPathUnder(resolved, root));
    if (isGitRepo || isUnderProjectRoot) return resolved;
  }

  return findWorkspaceFromPath(decoded[0], projectRoots);
}

function discoverTranscripts(homeDir: string): TranscriptTarget[] {
  const targets: TranscriptTarget[] = [];
  for (const { surface, root } of surfaceRoots(homeDir)) {
    const brainDir = join(root, "brain");
    if (!existsSync(brainDir)) continue;
    let entries: Array<{ name: string; isDirectory: () => boolean }>;
    try {
      entries = readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const sorted = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const conversationId of sorted) {
      const file = join(brainDir, conversationId, ".system_generated", "logs", "transcript.jsonl");
      if (existsSync(file)) {
        targets.push({ surface, surfaceRoot: root, conversationId, file });
      }
    }
  }
  return targets;
}

function parseOccurredAt(raw: unknown, fallbackIso: string): string {
  const s = cleanString(raw);
  if (!s) return fallbackIso;
  const parsed = parseExplicitOffsetTimestamp(s);
  if (!parsed) return fallbackIso;
  return s.endsWith("Z") ? s : s.endsWith("z") ? `${s.slice(0, -1)}Z` : parsed.toISOString();
}

function compactRawJson(
  surface: AntigravitySurface,
  row: TranscriptRow,
  resolvedModel: string | null,
  inheritedModel: boolean
): Record<string, unknown> {
  // Never store prompt/response text (`content`), `thinking`, `tool_calls`,
  // or full `error` payloads — keep rawJson compact and privacy-safe.
  return {
    surface,
    ...(typeof row.type === "string" ? { type: row.type } : {}),
    ...(typeof row.status === "string" ? { status: row.status } : {}),
    ...(typeof row.source === "string" ? { source: row.source } : {}),
    ...(typeof row.step_index === "number" && Number.isFinite(row.step_index) ? { step_index: row.step_index } : {}),
    ...(resolvedModel !== null ? { model: resolvedModel } : {}),
    ...(inheritedModel ? { inheritedModel: true } : {}),
    input_tokens: normalizeTokenCount(row.input_tokens),
    cache_read_tokens: normalizeTokenCount(row.cache_read_tokens),
    ...(row.cache_write_tokens != null || row.cache_creation_input_tokens != null
      ? { cache_write_tokens: normalizeTokenCount(row.cache_write_tokens ?? row.cache_creation_input_tokens) }
      : {}),
    output_tokens: normalizeTokenCount(row.output_tokens),
    ...(typeof row.created_at === "string" ? { created_at: row.created_at } : {}),
  };
}

export function parseAntigravityUsage(config: ParserConfig): ParserResult {
  const warnings: string[] = [];
  const events: UsageEventInput[] = [];
  const roots = surfaceRoots(config.homeDir);
  if (!roots.some(({ root }) => existsSync(root))) {
    return {
      events,
      warnings: [`Antigravity directories not found under ${join(config.homeDir, ".gemini")}`],
    };
  }

  const workspaceMap = loadWorkspaceMap(config.homeDir, warnings);
  const seenEventIds = new Set<string>();
  const targets = discoverTranscripts(config.homeDir);

  const PLANNER_NEEDLE = Buffer.from("PLANNER_RESPONSE");

  for (const target of targets) {
    const { surface, conversationId, file } = target;
    if (config.cursor && shouldSkipAppendOnlyFile(file, config.cursor)) continue;
    const emitAfter = config.cursor ? appendStartOffset(file, config.cursor) : 0;
    const saved = config.cursor?.files[pathCacheKey(file)];

    const workspacePath = resolveAntigravityWorkspacePath(workspaceMap.get(conversationId), config.projectRoots);
    const projectName = inferProjectName(workspacePath);
    let fallbackTime: string;
    try {
      fallbackTime = statSync(file).mtime.toISOString();
    } catch {
      fallbackTime = new Date().toISOString();
    }

    let lastModel: string | null = saved?.lastModel !== undefined ? saved.lastModel : null;
    let resolvedPrefixModel = saved?.lastModel !== undefined;
    let prefixScanLimit: number | null = null;
    let streamResult: { byteLength: number; effectiveStart: number; lineCount: number | undefined };

    try {
      const startLineNumber =
        emitAfter > 0 && saved?.lineCount !== undefined && findLineStartOffset(file, emitAfter) === emitAfter
          ? saved.lineCount + 1
          : undefined;
      streamResult = forEachJsonlLineFrom(
        file,
        emitAfter,
        ({ text: line, endOffset, getLineNumber }) => {
          if (!line.trim()) return;
          let row: TranscriptRow;
          try {
            row = JSON.parse(line) as TranscriptRow;
          } catch (error) {
            if (endOffset > emitAfter) {
              warnings.push(`Failed to parse Antigravity ${file}:${getLineNumber()}: ${(error as Error).message}`);
            }
            return;
          }
          if (!row || typeof row !== "object") return;

          const rowType = cleanString(row.type);
          const explicitModel = cleanString(row.model);
          if (rowType === "PLANNER_RESPONSE" && explicitModel) {
            lastModel = explicitModel;
          }

          if (endOffset <= emitAfter) return;
          if (rowType !== "PLANNER_RESPONSE" && rowType !== "CHECKPOINT") return;

          if (rowType === "CHECKPOINT" && explicitModel === null && lastModel === null && emitAfter > 0 && !resolvedPrefixModel) {
            resolvedPrefixModel = true;
            prefixScanLimit ??= findLineStartOffset(file, emitAfter);
            scanRawLinesBackward(file, prefixScanLimit, (lineBuf) => {
              if (!lineBuf.includes(PLANNER_NEEDLE)) return;
              try {
                const prevRow = JSON.parse(lineBuf.toString("utf8")) as TranscriptRow;
                if (cleanString(prevRow?.type) === "PLANNER_RESPONSE") {
                  const prevModel = cleanString(prevRow.model);
                  if (prevModel) {
                    lastModel = prevModel;
                    return false;
                  }
                }
              } catch {
                // Ignore malformed historical line during backward scan.
              }
            });
          }

          const rawInput = normalizeTokenCount(row.input_tokens);
          const cachedInputTokens = normalizeTokenCount(row.cache_read_tokens);
          const cacheWriteTokens = normalizeTokenCount(row.cache_write_tokens ?? row.cache_creation_input_tokens);
          // Tokenizer convention: inputTokens = total input the model saw (fresh + cache read + cache write).
          const inputTokens = rawInput + cachedInputTokens + cacheWriteTokens;
          const outputTokens = normalizeTokenCount(row.output_tokens);
          const totalTokens = inputTokens + outputTokens;
          if (totalTokens === 0) return;

          const inheritedModel = rowType === "CHECKPOINT" && explicitModel === null && lastModel !== null;
          const model = rowType === "CHECKPOINT" ? explicitModel ?? lastModel : explicitModel;
          const stepKey =
            typeof row.step_index === "number" && Number.isSafeInteger(row.step_index) && row.step_index >= 0
              ? String(row.step_index)
              : `line-${getLineNumber()}`;
          const sourceEventId = `antigravity:${conversationId}:${stepKey}:${rowType}`;
          if (seenEventIds.has(sourceEventId)) return;
          seenEventIds.add(sourceEventId);

          events.push({
            source: "antigravity",
            sourceEventId,
            projectName,
            sessionId: conversationId,
            workspacePath,
            model,
            inputTokens,
            outputTokens,
            cachedInputTokens,
            cacheWriteTokens,
            totalTokens,
            occurredAt: parseOccurredAt(row.created_at, fallbackTime),
            rawJson: compactRawJson(surface, row, model, inheritedModel),
          });
        },
        { startLineNumber }
      );
    } catch (error) {
      warnings.push(`Failed to read Antigravity transcript ${file}: ${(error as Error).message}`);
      continue;
    }

    if (config.cursor) {
      recordFile(file, config.cursor, streamResult.byteLength, {
        lastModel,
        ...(streamResult.lineCount !== undefined ? { lineCount: streamResult.lineCount } : {})
      });
    }
  }

  return { events, warnings };
}

export function diagnoseAntigravity(homeDir: string, projectRoots: string[] = [join(homeDir, "project")]): string[] {
  const roots = surfaceRoots(homeDir).filter(({ root }) => existsSync(root));
  if (roots.length === 0) return [];

  const warnings: string[] = [];
  const workspaceMap = loadWorkspaceMap(homeDir, warnings);
  const targets = discoverTranscripts(homeDir);
  const found: string[] = [];

  for (const { surface, root } of roots) {
    const dbExists = existsSync(join(root, "conversation_summaries.db"));
    const surfaceCount = targets.filter((t) => t.surface === surface).length;
    found.push(`${root} (${surface}, summaryDb=${dbExists ? "yes" : "no"}, transcripts=${surfaceCount})`);
  }

  for (const target of targets) {
    const workspacePath = resolveAntigravityWorkspacePath(workspaceMap.get(target.conversationId), projectRoots);
    let turns = 0;
    try {
      forEachJsonlLineFrom(target.file, 0, ({ text }) => {
        if (!text.trim()) return;
        try {
          const row = JSON.parse(text) as TranscriptRow;
          if (row.type !== "PLANNER_RESPONSE" && row.type !== "CHECKPOINT") return;
          const total =
            normalizeTokenCount(row.input_tokens) +
            normalizeTokenCount(row.cache_read_tokens) +
            normalizeTokenCount(row.cache_write_tokens ?? row.cache_creation_input_tokens) +
            normalizeTokenCount(row.output_tokens);
          if (total > 0) turns += 1;
        } catch {
          // Ignore malformed lines during diagnostics.
        }
      });
    } catch {
      // Unreadable transcript — still list path.
    }
    found.push(`  [${target.surface}] ${target.file} (workspace: ${workspacePath ?? "unknown"}, usage rows: ${turns})`);
  }

  for (const w of warnings) found.push(`  warning: ${w}`);
  return found;
}
