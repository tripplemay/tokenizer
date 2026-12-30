import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { appendStartOffset, recordFile, shouldSkipAppendOnlyFile, shouldSkipFile } from "@/cli/cursor";
import { findWorkspaceFromPath, inferProjectName } from "@/cli/project";
import { findLineStartOffset, forEachJsonlLineFrom } from "@/parsers/jsonl";
import { pathCacheKey } from "@/shared/path";
import { normalizeTokenCount, UsageEventInput } from "@/shared/usage";
import { normalizeToUtcIso } from "@/shared/timezone";
import { ParserConfig, ParserResult } from "./types";

const NANODOLLARS_PER_USD = 1e10;

type GrokModelUsageEntry = {
  inputTokens?: unknown;
  outputTokens?: unknown;
  totalTokens?: unknown;
  cachedReadTokens?: unknown;
  cacheCreationTokens?: unknown;
  reasoningTokens?: unknown;
  modelCalls?: unknown;
  apiDurationMs?: unknown;
  costUsdTicks?: unknown;
};

type GrokTurnUsage = GrokModelUsageEntry & {
  numTurns?: unknown;
  modelUsage?: Record<string, GrokModelUsageEntry>;
};

type GrokSummaryMeta = {
  cwd: string | null;
  sessionId: string | null;
  fallbackModel: string | null;
  gitBranch: string | null;
};

type GrokUpdateTarget = {
  file: string;
  sessionDir: string;
  encodedCwd: string | null;
  sessionDirName: string;
};

type GrokAgentHostUsageTarget = {
  file: string;
  sessionDir: string;
  sessionDirName: string;
};

type GrokAgentHostMeta = {
  workspacePath: string | null;
  sessionId: string | null;
};

type GrokAgentHostTurn = GrokModelUsageEntry & {
  turnNumber?: unknown;
  endedAt?: unknown;
  turnId?: unknown;
  turnCount?: unknown;
  primaryModelId?: unknown;
  costIsPartial?: unknown;
  usageIsIncomplete?: unknown;
  modelUsage?: Record<string, GrokModelUsageEntry>;
};

function cleanString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolveGrokHome(homeDir: string, env?: Record<string, string | undefined>): string {
  const override = env?.GROK_HOME?.trim();
  return override ? override : join(homeDir, ".grok");
}

function safeDecodeSegment(segment: string | null): string | null {
  if (!segment) return null;
  try {
    const decoded = decodeURIComponent(segment).trim();
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

function readSummaryMeta(startDir: string, sessionsRoot: string): GrokSummaryMeta {
  let cursorDir = startDir;
  for (let depth = 0; depth < 6; depth += 1) {
    const summaryPath = join(cursorDir, "summary.json");
    if (existsSync(summaryPath)) {
      try {
        const parsed = JSON.parse(readFileSync(summaryPath, "utf8")) as Record<string, unknown>;
        const info = isPlainObject(parsed.info) ? parsed.info : null;
        return {
          cwd:
            cleanString(info?.cwd) ??
            cleanString(parsed.cwd) ??
            cleanString(parsed.git_root_dir) ??
            cleanString(info?.git_root_dir),
          sessionId:
            cleanString(info?.id) ??
            cleanString(parsed.id) ??
            cleanString(parsed.sessionId),
          fallbackModel:
            cleanString(parsed.current_model_id) ??
            cleanString(parsed.model) ??
            cleanString(info?.current_model_id),
          gitBranch: cleanString(parsed.head_branch) ?? cleanString(info?.head_branch),
        };
      } catch {
        return { cwd: null, sessionId: null, fallbackModel: null, gitBranch: null };
      }
    }
    if (cursorDir === sessionsRoot) break;
    const parent = dirname(cursorDir);
    if (parent === cursorDir || parent === sessionsRoot) break;
    cursorDir = parent;
  }
  return { cwd: null, sessionId: null, fallbackModel: null, gitBranch: null };
}

function discoverSessionUpdates(sessionsRoot: string): GrokUpdateTarget[] {
  if (!existsSync(sessionsRoot)) return [];
  const targets: GrokUpdateTarget[] = [];

  function walk(dir: string) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? 1 : -1;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (entry.isFile() && entry.name === "updates.jsonl") {
        const sessionDir = dirname(fullPath);
        const relParts = relative(sessionsRoot, fullPath).split(sep).filter(Boolean);
        const encodedCwd = relParts.length >= 3 ? relParts[0] : null;
        const sessionDirName = relParts.length >= 2 ? relParts[relParts.length - 2] : basename(sessionDir);
        targets.push({ file: fullPath, sessionDir, encodedCwd, sessionDirName });
      }
    }
  }

  walk(sessionsRoot);
  return targets;
}

function discoverAgentHostUsageFiles(agentHostSessionsRoot: string): GrokAgentHostUsageTarget[] {
  if (!existsSync(agentHostSessionsRoot)) return [];
  let entries;
  try {
    entries = readdirSync(agentHostSessionsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const targets: GrokAgentHostUsageTarget[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const sessionDir = join(agentHostSessionsRoot, entry.name);
    const usageFile = join(sessionDir, "usage.json");
    try {
      const st = lstatSync(usageFile);
      if (!st.isFile() || st.isSymbolicLink()) continue;
    } catch {
      continue;
    }
    targets.push({ file: usageFile, sessionDir, sessionDirName: entry.name });
  }
  return targets;
}

function readAgentHostMeta(sessionDir: string): GrokAgentHostMeta {
  const metaPath = join(sessionDir, "meta.json");
  try {
    const st = lstatSync(metaPath);
    if (!st.isFile() || st.isSymbolicLink()) {
      return { workspacePath: null, sessionId: null };
    }
    const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as unknown;
    if (!isPlainObject(parsed)) {
      return { workspacePath: null, sessionId: null };
    }
    const workspacePaths = Array.isArray(parsed.workspacePaths) ? parsed.workspacePaths : [];
    const firstWorkspace = workspacePaths.map(cleanString).find((v): v is string => v !== null) ?? null;
    return {
      workspacePath: firstWorkspace,
      sessionId: cleanString(parsed.sessionId),
    };
  } catch {
    return { workspacePath: null, sessionId: null };
  }
}

function buildCompactAgentHostRawJson(
  turn: GrokAgentHostTurn,
  entry: GrokModelUsageEntry
): Record<string, unknown> {
  return {
    sourceFormat: "agent-host-usage",
    ...(typeof turn.turnNumber === "number" && Number.isFinite(turn.turnNumber)
      ? { turnNumber: turn.turnNumber }
      : {}),
    ...(typeof entry.modelCalls === "number" && Number.isFinite(entry.modelCalls)
      ? { modelCalls: entry.modelCalls }
      : {}),
    ...(typeof entry.apiDurationMs === "number" && Number.isFinite(entry.apiDurationMs)
      ? { apiDurationMs: entry.apiDurationMs }
      : {}),
    ...(typeof turn.turnCount === "number" && Number.isFinite(turn.turnCount)
      ? { numTurns: turn.turnCount }
      : {}),
    ...(typeof entry.costUsdTicks === "number" && Number.isFinite(entry.costUsdTicks) && entry.costUsdTicks >= 0
      ? { costUsdTicks: entry.costUsdTicks }
      : {}),
    ...(typeof turn.costIsPartial === "boolean" ? { costIsPartial: turn.costIsPartial } : {}),
    ...(typeof turn.usageIsIncomplete === "boolean" ? { usageIsIncomplete: turn.usageIsIncomplete } : {}),
  };
}

function resolveIsoTimestamp(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) {
    return normalizeToUtcIso(value.trim());
  }
  return null;
}

function normalizeModelUsageEntries(
  rawModelUsage: unknown,
  fallbackModel: string | null,
  fallbackEntry: GrokModelUsageEntry
): Array<[string | null, GrokModelUsageEntry]> {
  const entries: Array<[string | null, GrokModelUsageEntry]> = isPlainObject(rawModelUsage)
    ? Object.entries(rawModelUsage)
        .filter(([, value]) => isPlainObject(value))
        .map(([modelKey, value]) => [cleanString(modelKey), value as GrokModelUsageEntry])
    : [];
  if (entries.length === 0) {
    entries.push([fallbackModel, fallbackEntry]);
  }
  return entries;
}

function buildUsageEventFromEntry(params: {
  sourceEventId: string;
  projectName: string | null;
  sessionId: string;
  workspacePath: string | null;
  gitBranch: string | null;
  model: string | null;
  entry: GrokModelUsageEntry;
  occurredAt: string;
  rawJson: Record<string, unknown>;
}): UsageEventInput | null {
  // Verified Grok Build schema invariant (legacy updates.jsonl and agent-host
  // 2.x usage.json): inputTokens already includes cachedReadTokens +
  // cacheCreationTokens, and outputTokens already includes reasoningTokens.
  const cachedInputTokens = normalizeTokenCount(params.entry.cachedReadTokens);
  const cacheWriteTokens = normalizeTokenCount(params.entry.cacheCreationTokens);
  const rawInput = normalizeTokenCount(params.entry.inputTokens);
  const inputTokens = Math.max(rawInput, cachedInputTokens + cacheWriteTokens);
  const outputTokens = normalizeTokenCount(params.entry.outputTokens);
  const reasoningOutputTokens = normalizeTokenCount(params.entry.reasoningTokens);
  const totalTokens = inputTokens + outputTokens;
  if (totalTokens === 0) return null;

  const costUsd = resolveCostUsd(params.entry.costUsdTicks);

  return {
    source: "grok-build",
    sourceEventId: params.sourceEventId,
    projectName: params.projectName,
    sessionId: params.sessionId,
    workspacePath: params.workspacePath,
    gitBranch: params.gitBranch,
    model: params.model,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    reasoningOutputTokens,
    totalTokens,
    ...(costUsd != null ? { costUsd } : {}),
    occurredAt: params.occurredAt,
    rawJson: params.rawJson,
  };
}

function resolveTimestamp(row: Record<string, unknown>, meta: Record<string, unknown> | null, fallbackIso: string): string {
  const agentTs = meta?.agentTimestampMs;
  if (typeof agentTs === "number" && Number.isFinite(agentTs) && agentTs > 0) {
    return new Date(agentTs).toISOString();
  }
  const ts = row.timestamp;
  if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
    const ms = ts < 1e12 ? ts * 1000 : ts;
    return new Date(ms).toISOString();
  }
  if (typeof ts === "string" && ts.trim()) {
    const normalized = normalizeToUtcIso(ts.trim());
    if (normalized) return normalized;
  }
  return fallbackIso;
}

function extractTurnEnvelope(row: Record<string, unknown>): {
  update: Record<string, unknown>;
  sessionId: string | null;
  meta: Record<string, unknown> | null;
} | null {
  const params = isPlainObject(row.params) ? row.params : null;
  const wrapped = params && isPlainObject(params.update) ? params.update : null;
  if (wrapped && cleanString(wrapped.sessionUpdate) === "turn_completed") {
    return {
      update: wrapped,
      sessionId: cleanString(params?.sessionId),
      meta: params && isPlainObject(params._meta) ? params._meta : null,
    };
  }
  if (cleanString(row.sessionUpdate) === "turn_completed") {
    return {
      update: row,
      sessionId: cleanString(row.sessionId),
      meta: isPlainObject(row._meta) ? row._meta : null,
    };
  }
  return null;
}

function resolveCostUsd(ticks: unknown): number | null {
  if (typeof ticks !== "number" || !Number.isFinite(ticks) || ticks < 0) return null;
  return Number((ticks / NANODOLLARS_PER_USD).toFixed(10));
}

function buildCompactRawJson(
  update: Record<string, unknown>,
  entry: GrokModelUsageEntry,
  numTurns: unknown
): Record<string, unknown> {
  return {
    ...(cleanString(update.prompt_id) ? { promptId: cleanString(update.prompt_id) } : {}),
    ...(cleanString(update.stop_reason) ? { stopReason: cleanString(update.stop_reason) } : {}),
    ...(typeof entry.modelCalls === "number" && Number.isFinite(entry.modelCalls)
      ? { modelCalls: entry.modelCalls }
      : {}),
    ...(typeof entry.apiDurationMs === "number" && Number.isFinite(entry.apiDurationMs)
      ? { apiDurationMs: entry.apiDurationMs }
      : {}),
    ...(typeof update.elapsed_ms === "number" && Number.isFinite(update.elapsed_ms)
      ? { elapsedMs: update.elapsed_ms }
      : {}),
    ...(typeof numTurns === "number" && Number.isFinite(numTurns) ? { numTurns } : {}),
    ...(typeof entry.costUsdTicks === "number" && Number.isFinite(entry.costUsdTicks) && entry.costUsdTicks >= 0
      ? { costUsdTicks: entry.costUsdTicks }
      : {}),
  };
}

export function parseGrokBuildUsage(
  config: ParserConfig,
  env?: Record<string, string | undefined>
): ParserResult {
  const warnings: string[] = [];
  const events: UsageEventInput[] = [];
  const grokHome = resolveGrokHome(config.homeDir, env);
  const sessionsRoot = join(grokHome, "sessions");
  const agentHostSessionsRoot = join(grokHome, "agent-host", "sessions");
  const seenEventIds = new Set<string>();

  if (existsSync(sessionsRoot)) {
    const targets = discoverSessionUpdates(sessionsRoot);

    for (const target of targets) {
      const { file, sessionDir, encodedCwd, sessionDirName } = target;
      if (config.cursor && shouldSkipAppendOnlyFile(file, config.cursor)) continue;
      const emitAfter = config.cursor ? appendStartOffset(file, config.cursor) : 0;
      const saved = config.cursor?.files[pathCacheKey(file)];

      const summary = readSummaryMeta(sessionDir, sessionsRoot);
      const decodedCwd = safeDecodeSegment(encodedCwd);
      const cwdCandidate = summary.cwd ?? decodedCwd;
      const workspacePath = cwdCandidate ? findWorkspaceFromPath(cwdCandidate, config.projectRoots) : null;
      const projectName = inferProjectName(workspacePath);

      let fallbackTime: string;
      try {
        fallbackTime = statSync(file).mtime.toISOString();
      } catch {
        fallbackTime = new Date().toISOString();
      }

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

            let row: Record<string, unknown>;
            try {
              row = JSON.parse(line) as Record<string, unknown>;
            } catch (error) {
              warnings.push(`Failed to parse Grok Build ${file}:${getLineNumber()}: ${(error as Error).message}`);
              return;
            }
            if (!isPlainObject(row)) return;

            const envelope = extractTurnEnvelope(row);
            if (!envelope) return;

            const { update, meta } = envelope;
            const usage = isPlainObject(update.usage) ? (update.usage as GrokTurnUsage) : null;
            if (!usage) return;

            const sessionId = envelope.sessionId ?? summary.sessionId ?? sessionDirName;
            const turnKey = cleanString(meta?.eventId) ?? cleanString(update.prompt_id) ?? `line-${getLineNumber()}`;
            const occurredAt = resolveTimestamp(row, meta, fallbackTime);
            const modelEntries = normalizeModelUsageEntries(usage.modelUsage, summary.fallbackModel, usage);

            for (const [model, entry] of modelEntries) {
              const sourceEventId = `grok-build:${sessionId}:${turnKey}:${model ?? "unknown"}`;
              if (seenEventIds.has(sourceEventId)) continue;
              const event = buildUsageEventFromEntry({
                sourceEventId,
                projectName,
                sessionId,
                workspacePath,
                gitBranch: summary.gitBranch,
                model,
                entry,
                occurredAt,
                rawJson: buildCompactRawJson(update, entry, usage.numTurns),
              });
              if (!event) continue;
              seenEventIds.add(sourceEventId);
              events.push(event);
            }
          },
          { startLineNumber }
        );
      } catch (error) {
        warnings.push(`Failed to read Grok Build session ${file}: ${(error as Error).message}`);
        continue;
      }

      if (config.cursor) {
        recordFile(
          file,
          config.cursor,
          streamResult.byteLength,
          streamResult.lineCount !== undefined ? { lineCount: streamResult.lineCount } : undefined
        );
      }
    }
  }

  if (existsSync(agentHostSessionsRoot)) {
    const agentHostTargets = discoverAgentHostUsageFiles(agentHostSessionsRoot);

    for (const target of agentHostTargets) {
      const { file, sessionDir, sessionDirName } = target;
      if (config.cursor && shouldSkipFile(file, config.cursor)) continue;

      let preStat;
      let raw: string;
      let postStat;
      try {
        preStat = lstatSync(file);
        if (!preStat.isFile() || preStat.isSymbolicLink()) {
          warnings.push(`Skipped non-regular Grok Build agent-host usage ${file}`);
          continue;
        }
        raw = readFileSync(file, "utf8");
        postStat = lstatSync(file);
      } catch (error) {
        warnings.push(`Failed to read Grok Build agent-host usage ${file}: ${(error as Error).message}`);
        continue;
      }

      const statStable =
        postStat.isFile() &&
        !postStat.isSymbolicLink() &&
        postStat.mtimeMs === preStat.mtimeMs &&
        postStat.size === preStat.size &&
        postStat.ino === preStat.ino &&
        postStat.dev === preStat.dev;

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        warnings.push(`Failed to parse Grok Build agent-host usage ${file}: ${(error as Error).message}`);
        continue;
      }

      if (!isPlainObject(parsed) || !Array.isArray(parsed.turns)) {
        warnings.push(`Invalid Grok Build agent-host usage ${file}: expected object with turns array`);
        continue;
      }

      const meta = readAgentHostMeta(sessionDir);
      const workspacePath = meta.workspacePath
        ? findWorkspaceFromPath(meta.workspacePath, config.projectRoots)
        : null;
      const projectName = inferProjectName(workspacePath);
      const sessionId = cleanString(parsed.sessionId) ?? meta.sessionId ?? sessionDirName;
      const sessionSummary = isPlainObject(parsed.session) ? parsed.session : null;
      const sessionFallbackModel = cleanString(sessionSummary?.primaryModelId);
      const snapshotUpdatedAt = resolveIsoTimestamp(parsed.updatedAt);
      const fallbackTime = snapshotUpdatedAt ?? preStat.mtime.toISOString();

      for (let index = 0; index < parsed.turns.length; index += 1) {
        const rawTurn = parsed.turns[index];
        if (!isPlainObject(rawTurn)) continue;
        const turn = rawTurn as GrokAgentHostTurn;

        // turnNumber is NOT unique in agent-host usage.json (parent and subagent
        // turns share the same turnNumber); always key on turnId when present.
        const turnId =
          cleanString(turn.turnId) ??
          `turn-${typeof turn.turnNumber === "number" && Number.isSafeInteger(turn.turnNumber) ? turn.turnNumber : index + 1}-${index}`;
        const occurredAt = resolveIsoTimestamp(turn.endedAt) ?? fallbackTime;
        const turnFallbackModel = cleanString(turn.primaryModelId) ?? sessionFallbackModel;
        const modelEntries = normalizeModelUsageEntries(turn.modelUsage, turnFallbackModel, turn);

        for (const [model, entry] of modelEntries) {
          const sourceEventId = `grok-build:${sessionId}:${turnId}:${model ?? "unknown"}`;
          if (seenEventIds.has(sourceEventId)) continue;
          const event = buildUsageEventFromEntry({
            sourceEventId,
            projectName,
            sessionId,
            workspacePath,
            gitBranch: null,
            model,
            entry,
            occurredAt,
            rawJson: buildCompactAgentHostRawJson(turn, entry),
          });
          if (!event) continue;
          seenEventIds.add(sourceEventId);
          events.push(event);
        }
      }

      // On concurrent modification, emit the already-parsed valid snapshot
      // (idempotent via server upsert) but warn and leave the cursor unadvanced
      // so the next run re-reads the settled file. Store preStat directly to
      // avoid a third statSync TOCTOU window inside recordFile().
      if (!statStable) {
        warnings.push(`Grok Build agent-host usage ${file} changed while reading; will retry next run`);
      } else if (config.cursor) {
        config.cursor.files[pathCacheKey(file)] = { mtimeMs: preStat.mtimeMs, size: preStat.size };
      }
    }
  }

  return { events, warnings };
}

function summarizeGrokAuthStatus(authPath: string): string {
  if (!existsSync(authPath)) return "missing";
  try {
    const parsed = JSON.parse(readFileSync(authPath, "utf8")) as unknown;
    if (!isPlainObject(parsed)) return "invalid";
    const entries = Object.entries(parsed);
    const hasOauth = entries.some(([k, v]) => {
      if (!isPlainObject(v)) return false;
      const mode = cleanString(v.auth_mode);
      const token = cleanString(v.key) ?? cleanString(v.access_token);
      return Boolean(token) && (mode === "oauth" || (k.startsWith("https://auth.x.ai::") && mode !== "api_key"));
    });
    if (hasOauth) return "oauth configured";
    const flatToken = cleanString(parsed.key) ?? cleanString(parsed.access_token);
    if (flatToken && cleanString(parsed.auth_mode) === "oauth") return "oauth configured";
    const hasCursorOidc = entries.some(([k, v]) => {
      if (!isPlainObject(v)) return false;
      const token = cleanString(v.key) ?? cleanString(v.access_token);
      if (!token || token.startsWith("xai-")) return false;
      const mode = cleanString(v.auth_mode)?.toLowerCase();
      const issuer = cleanString(v.oidc_issuer)?.toLowerCase();
      return k === "cursor::session" || (mode === "oidc" && Boolean(issuer?.includes("cursor")));
    });
    if (hasCursorOidc) return "cursor oidc session (quota tracked via cursor provider)";
    return "present (no oauth session; api_key only)";
  } catch {
    return "unreadable";
  }
}

export function diagnoseGrokBuild(
  homeDir: string,
  env?: Record<string, string | undefined>
): string[] {
  const grokHome = resolveGrokHome(homeDir, env);
  if (!existsSync(grokHome)) return [];

  const sessionsRoot = join(grokHome, "sessions");
  const targets = discoverSessionUpdates(sessionsRoot);
  const agentHostSessionsRoot = join(grokHome, "agent-host", "sessions");
  const agentHostTargets = discoverAgentHostUsageFiles(agentHostSessionsRoot);
  const authStatus = summarizeGrokAuthStatus(join(grokHome, "auth.json"));

  const lines = [
    `Grok Build home: ${grokHome}`,
    `  sessions updates.jsonl files: ${targets.length}`,
    `  agent-host sessions usage.json files: ${agentHostTargets.length}`,
    `  auth.json status: ${authStatus}`,
  ];
  for (const target of targets.slice(0, 10)) {
    lines.push(`  - ${target.file}`);
  }
  if (targets.length > 10) {
    lines.push(`  ... and ${targets.length - 10} more session files`);
  }
  for (const target of agentHostTargets.slice(0, 10)) {
    lines.push(`  - ${target.file}`);
  }
  if (agentHostTargets.length > 10) {
    lines.push(`  ... and ${agentHostTargets.length - 10} more agent-host usage files`);
  }
  return lines;
}
