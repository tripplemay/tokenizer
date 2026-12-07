import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { appendStartOffset, recordFile, shouldSkipAppendOnlyFile } from "@/cli/cursor";
import { defaultCursorHooksPath, defaultCursorUsagePath, isTokenizerCursorHookEntry } from "@/cli/cursor-hook";
import { findWorkspaceFromPath, inferProjectName } from "@/cli/project";
import { findLineStartOffset, forEachJsonlLineFrom } from "@/parsers/jsonl";
import { isPathUnder, pathCacheKey } from "@/shared/path";
import { normalizeTokenCount, UsageEventInput } from "@/shared/usage";
import { ParserConfig, ParserResult } from "./types";

type CursorUsageRow = {
  ts?: unknown;
  hook_event_name?: unknown;
  conversation_id?: unknown;
  generation_id?: unknown;
  model?: unknown;
  workspace_roots?: unknown;
  status?: unknown;
  loop_count?: unknown;
  input_tokens?: unknown;
  output_tokens?: unknown;
  cache_read_tokens?: unknown;
  cache_write_tokens?: unknown;
};

function cleanString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveWorkspace(rootsRaw: unknown, projectRoots: string[]): string | null {
  if (!Array.isArray(rootsRaw) || rootsRaw.length === 0) return null;
  const roots = rootsRaw.map(cleanString).filter((v): v is string => v !== null);
  if (roots.length === 0) return null;

  for (const candidate of roots) {
    const resolved = findWorkspaceFromPath(candidate, projectRoots);
    if (!resolved) continue;
    const isGitRepo = existsSync(join(resolved, ".git"));
    const isUnderProjectRoot = projectRoots.some((root) => resolved !== root && isPathUnder(resolved, root));
    if (isGitRepo || isUnderProjectRoot) return resolved;
  }

  return findWorkspaceFromPath(roots[0], projectRoots);
}

function parseTimestamp(raw: unknown, fallbackIso: string): string {
  const s = cleanString(raw);
  if (!s) return fallbackIso;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallbackIso;
}

export function parseCursorUsage(
  config: ParserConfig,
  env?: Record<string, string | undefined>
): ParserResult {
  const warnings: string[] = [];
  const events: UsageEventInput[] = [];
  const file = defaultCursorUsagePath(config.homeDir, env);
  if (!existsSync(file)) return { events, warnings };

  if (config.cursor && shouldSkipAppendOnlyFile(file, config.cursor)) {
    return { events, warnings };
  }
  const emitAfter = config.cursor ? appendStartOffset(file, config.cursor) : 0;
  const saved = config.cursor?.files[pathCacheKey(file)];

  let fallbackTime: string;
  try {
    fallbackTime = statSync(file).mtime.toISOString();
  } catch {
    fallbackTime = new Date().toISOString();
  }

  const seenEventIds = new Set<string>();
  let streamResult: { byteLength: number; lineCount: number | undefined };
  try {
    const startLineNumber =
      emitAfter > 0 && saved?.lineCount !== undefined && findLineStartOffset(file, emitAfter) === emitAfter
        ? saved.lineCount + 1
        : undefined;
    streamResult = forEachJsonlLineFrom(
      file,
      emitAfter,
      ({ text: line, endOffset, getLineNumber }) => {
        if (endOffset <= emitAfter) return;
        if (!line.trim()) return;

        let row: CursorUsageRow;
        try {
          row = JSON.parse(line) as CursorUsageRow;
        } catch (error) {
          warnings.push(`Failed to parse Cursor usage ${file}:${getLineNumber()}: ${(error as Error).message}`);
          return;
        }
        if (!isPlainObject(row)) return;

        // Cursor stop/afterAgentResponse hooks report input_tokens inclusive of
        // cache_read_tokens + cache_write_tokens.
        const cachedInputTokens = normalizeTokenCount(row.cache_read_tokens);
        const cacheWriteTokens = normalizeTokenCount(row.cache_write_tokens);
        const rawInput = normalizeTokenCount(row.input_tokens);
        const inputTokens = Math.max(rawInput, cachedInputTokens + cacheWriteTokens);
        const outputTokens = normalizeTokenCount(row.output_tokens);
        const totalTokens = inputTokens + outputTokens;
        if (totalTokens === 0) return;

        const conversationId = cleanString(row.conversation_id);
        const generationId = cleanString(row.generation_id);
        const occurredAt = parseTimestamp(row.ts, fallbackTime);
        const sourceEventId =
          conversationId && generationId
            ? `cursor:${conversationId}:${generationId}`
            : generationId
              ? `cursor:gen:${generationId}`
              : `cursor:line:${getLineNumber()}:${occurredAt}`;

        if (seenEventIds.has(sourceEventId)) return;
        seenEventIds.add(sourceEventId);

        const workspacePath = resolveWorkspace(row.workspace_roots, config.projectRoots);
        const projectName = inferProjectName(workspacePath);
        const model = cleanString(row.model);
        const hookEvent = cleanString(row.hook_event_name);
        const status = cleanString(row.status);
        const loopCount =
          typeof row.loop_count === "number" && Number.isSafeInteger(row.loop_count) && row.loop_count >= 0
            ? row.loop_count
            : undefined;

        events.push({
          source: "cursor",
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
          occurredAt,
          rawJson: {
            ...(hookEvent ? { hookEvent } : {}),
            ...(status ? { status } : {}),
            ...(loopCount !== undefined ? { loopCount } : {}),
          },
        });
      },
      { startLineNumber }
    );
  } catch (error) {
    warnings.push(`Failed to read Cursor usage log ${file}: ${(error as Error).message}`);
    return { events, warnings };
  }

  if (config.cursor) {
    recordFile(
      file,
      config.cursor,
      streamResult.byteLength,
      streamResult.lineCount !== undefined ? { lineCount: streamResult.lineCount } : undefined
    );
  }
  return { events, warnings };
}

function hasCursorFileCredentials(
  homeDir: string,
  env?: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform
): boolean {
  const xdgConfig = env?.XDG_CONFIG_HOME?.trim() || join(homeDir, ".config");
  const appData = env?.APPDATA?.trim() || join(homeDir, "AppData", "Roaming");
  const candidates = [
    env?.CURSOR_AUTH_FILE?.trim(),
    join(homeDir, ".cursor", "auth.json"),
    join(xdgConfig, "cursor", "auth.json"),
    join(appData, "Cursor", "auth.json"),
    platform === "darwin"
      ? join(homeDir, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb")
      : platform === "win32"
        ? join(appData, "Cursor", "User", "globalStorage", "state.vscdb")
        : join(xdgConfig, "Cursor", "User", "globalStorage", "state.vscdb"),
  ].filter((p): p is string => Boolean(p));

  return candidates.some((p) => existsSync(p));
}

export function diagnoseCursor(
  homeDir: string,
  env?: Record<string, string | undefined>
): string[] {
  const cursorDir = join(homeDir, ".cursor");
  const usagePath = defaultCursorUsagePath(homeDir, env);
  const hooksPath = defaultCursorHooksPath(homeDir);
  const hasFileAuth = hasCursorFileCredentials(homeDir, env);

  if (!existsSync(cursorDir) && !existsSync(usagePath) && !hasFileAuth) {
    return [];
  }

  let hookStatus = "not installed (Run: tokenizer install-cursor-hook)";
  if (existsSync(hooksPath)) {
    try {
      const parsed = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
      const hooks = isPlainObject(parsed.hooks) ? parsed.hooks : null;
      const stopEntries = hooks && Array.isArray(hooks.stop) ? hooks.stop : [];
      if (stopEntries.some(isTokenizerCursorHookEntry)) {
        hookStatus = `installed (${hooksPath})`;
      }
    } catch {
      hookStatus = `unreadable hooks.json (${hooksPath})`;
    }
  }

  let usageStatus = `missing (${usagePath})`;
  if (existsSync(usagePath)) {
    try {
      const bytes = statSync(usagePath).size;
      usageStatus = `${usagePath} (${bytes} bytes)`;
    } catch {
      usageStatus = usagePath;
    }
  }

  const lines = [
    `Cursor CLI/IDE home: ${existsSync(cursorDir) ? cursorDir : "not detected"}`,
    `  stop hook: ${hookStatus}`,
    `  usage log: ${usageStatus}`,
    `  quota file auth: ${
      hasFileAuth
        ? "detected (file/state.vscdb)"
        : "not found (optional for quota; run: AGENT_CLI_CREDENTIAL_STORE=file cursor-agent login)"
    }`,
  ];
  return lines;
}
