import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "@/cli/atomic-file";
import { normalizeTokenCount } from "@/shared/usage";

const TOKENIZER_HOOK_COMMAND_RE = /tokenizer(?:\.exe)?["']?\s+cursor-hook\b/i;

function cleanString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function defaultCursorUsagePath(
  homeDir = homedir(),
  env?: Record<string, string | undefined>
): string {
  const override = env?.TOKENIZER_CURSOR_USAGE_PATH?.trim();
  return override ? override : join(homeDir, ".tokenizer", "cursor-usage.jsonl");
}

export function defaultCursorHooksPath(homeDir = homedir()): string {
  return join(homeDir, ".cursor", "hooks.json");
}

export function isTokenizerCursorHookEntry(entry: unknown): boolean {
  if (!isPlainObject(entry)) return false;
  return typeof entry.command === "string" && TOKENIZER_HOOK_COMMAND_RE.test(entry.command);
}

export function defaultCursorHookCommand(homeDir = homedir()): string {
  const localBin = join(homeDir, ".local", "bin", "tokenizer");
  if (existsSync(localBin)) {
    return /\s/.test(localBin) ? `"${localBin}" cursor-hook` : `${localBin} cursor-hook`;
  }
  return "tokenizer cursor-hook";
}

export type CursorUsageLogRecord = {
  ts: string;
  hook_event_name?: string;
  conversation_id?: string;
  generation_id?: string;
  model?: string;
  workspace_roots?: string[];
  status?: string;
  loop_count?: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
};

export function recordCursorHookPayload(
  rawStdin: string,
  options?: {
    usagePath?: string;
    homeDir?: string;
    env?: Record<string, string | undefined>;
    now?: Date;
  }
): { recorded: boolean; reason?: string; usagePath: string } {
  const usagePath = options?.usagePath ?? defaultCursorUsagePath(options?.homeDir, options?.env);
  const trimmed = rawStdin.trim();
  if (!trimmed) {
    return { recorded: false, reason: "empty_input", usagePath };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { recorded: false, reason: "invalid_json", usagePath };
  }

  if (!isPlainObject(parsed)) {
    return { recorded: false, reason: "invalid_payload", usagePath };
  }

  const cached = normalizeTokenCount(parsed.cache_read_tokens ?? parsed.cacheReadTokens);
  const cacheWrite = normalizeTokenCount(parsed.cache_write_tokens ?? parsed.cacheWriteTokens);
  const rawInput = normalizeTokenCount(parsed.input_tokens ?? parsed.inputTokens);
  const inputTokens = Math.max(rawInput, cached + cacheWrite);
  const outputTokens = normalizeTokenCount(parsed.output_tokens ?? parsed.outputTokens);

  if (inputTokens + outputTokens === 0) {
    return { recorded: false, reason: "zero_tokens", usagePath };
  }

  const hookEventName = cleanString(parsed.hook_event_name ?? parsed.hookEventName);
  const conversationId = cleanString(parsed.conversation_id ?? parsed.conversationId);
  const generationId = cleanString(parsed.generation_id ?? parsed.generationId);
  const model = cleanString(parsed.model);
  const status = cleanString(parsed.status);
  const loopCountRaw = parsed.loop_count ?? parsed.loopCount;
  const loopCount =
    typeof loopCountRaw === "number" && Number.isSafeInteger(loopCountRaw) && loopCountRaw >= 0
      ? loopCountRaw
      : undefined;
  const workspaceRoots = Array.isArray(parsed.workspace_roots)
    ? parsed.workspace_roots.map(cleanString).filter((v): v is string => v !== null)
    : undefined;

  // Strict privacy allowlist: never persist `text`, `prompt`, `message`,
  // `transcript_path`, or any arbitrary keys from Cursor hook stdin.
  const record: CursorUsageLogRecord = {
    ts: (options?.now ?? new Date()).toISOString(),
    ...(hookEventName ? { hook_event_name: hookEventName } : {}),
    ...(conversationId ? { conversation_id: conversationId } : {}),
    ...(generationId ? { generation_id: generationId } : {}),
    ...(model ? { model } : {}),
    ...(workspaceRoots && workspaceRoots.length > 0 ? { workspace_roots: workspaceRoots } : {}),
    ...(status ? { status } : {}),
    ...(loopCount !== undefined ? { loop_count: loopCount } : {}),
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: cached,
    cache_write_tokens: cacheWrite,
  };

  mkdirSync(dirname(usagePath), { recursive: true });
  appendFileSync(usagePath, `${JSON.stringify(record)}\n`, "utf8");
  return { recorded: true, usagePath };
}

function readHooksConfig(hooksPath: string): Record<string, unknown> {
  if (!existsSync(hooksPath)) return { version: 1, hooks: {} };
  const raw = readFileSync(hooksPath, "utf8");
  if (!raw.trim()) return { version: 1, hooks: {} };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in Cursor hooks file ${hooksPath}: ${(err as Error).message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Cursor hooks file ${hooksPath} must contain a JSON object`);
  }
  return parsed;
}

export function installCursorHook(options?: {
  homeDir?: string;
  command?: string;
}): { hooksPath: string; changed: boolean; command: string } {
  const homeDir = options?.homeDir ?? homedir();
  const hooksPath = defaultCursorHooksPath(homeDir);
  const command = options?.command?.trim() || defaultCursorHookCommand(homeDir);

  const root = readHooksConfig(hooksPath);
  const existingHooks = isPlainObject(root.hooks) ? { ...root.hooks } : {};
  const existingStop = Array.isArray(existingHooks.stop) ? [...existingHooks.stop] : [];

  const idx = existingStop.findIndex(isTokenizerCursorHookEntry);
  let changed = false;
  if (idx >= 0) {
    const currentEntry = existingStop[idx] as Record<string, unknown>;
    if (currentEntry.command !== command) {
      existingStop[idx] = { ...currentEntry, command };
      changed = true;
    }
  } else {
    existingStop.push({ command });
    changed = true;
  }

  if (!existsSync(hooksPath) || root.version == null) {
    changed = true;
  }

  if (changed) {
    const nextRoot: Record<string, unknown> = {
      ...root,
      version: root.version ?? 1,
      hooks: {
        ...existingHooks,
        stop: existingStop,
      },
    };
    writeFileAtomic(hooksPath, `${JSON.stringify(nextRoot, null, 2)}\n`);
  }

  return { hooksPath, changed, command };
}

export function uninstallCursorHook(options?: {
  homeDir?: string;
}): { hooksPath: string; removed: number } {
  const homeDir = options?.homeDir ?? homedir();
  const hooksPath = defaultCursorHooksPath(homeDir);
  if (!existsSync(hooksPath)) return { hooksPath, removed: 0 };

  const root = readHooksConfig(hooksPath);
  if (!isPlainObject(root.hooks) || !Array.isArray(root.hooks.stop)) {
    return { hooksPath, removed: 0 };
  }

  const nextStop = root.hooks.stop.filter((entry) => !isTokenizerCursorHookEntry(entry));
  const removed = root.hooks.stop.length - nextStop.length;
  if (removed === 0) return { hooksPath, removed: 0 };

  const nextHooks: Record<string, unknown> = { ...root.hooks };
  if (nextStop.length > 0) {
    nextHooks.stop = nextStop;
  } else {
    delete nextHooks.stop;
  }

  const nextRoot: Record<string, unknown> = {
    ...root,
    hooks: nextHooks,
  };
  writeFileAtomic(hooksPath, `${JSON.stringify(nextRoot, null, 2)}\n`);
  return { hooksPath, removed };
}
