// Persisted proxy configuration, for the one backend that cannot carry
// environment variables.
//
// The launchd plist and the systemd unit both embed HTTPS_PROXY/HTTP_PROXY
// captured from the installing shell. Task Scheduler has no equivalent — a
// task definition cannot set environment variables at all. Without this, a
// Windows user behind a proxy installs successfully and then every heartbeat
// fails with "fetch failed", because the task inherits a session environment
// that never sourced their shell profile.
//
// So on install we snapshot the proxy vars to disk, and the agent falls back
// to that snapshot when the variables are absent from its own environment.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "@/cli/atomic-file";

export const proxyEnvPath = join(homedir(), ".tokenizer", "proxy.json");

export const PROXY_ENV_KEYS = [
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
  "all_proxy"
] as const;

export function captureProxyEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const captured: Record<string, string> = {};
  for (const key of PROXY_ENV_KEYS) {
    const value = env[key]?.trim();
    if (value) captured[key] = value;
  }
  return captured;
}

export function saveProxyEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const captured = captureProxyEnv(env);
  writeFileAtomic(proxyEnvPath, `${JSON.stringify(captured, null, 2)}\n`);
  return captured;
}

export function loadProxyEnv(path: string = proxyEnvPath): Record<string, string> {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed) result[key] = trimmed;
      }
    }
    return result;
  } catch {
    return {};
  }
}

const ALLOWED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks:"]);
const SCHEMELESS_HOST_PORT_RE = /^(?:\[[^\]]+\]|[^/:?#\s]+):\d+\/?$/;

export function normalizeProxyUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\s\u0000-\u001f]/.test(trimmed)) return null;

  let candidate = trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    if (!SCHEMELESS_HOST_PORT_RE.test(trimmed)) return null;
    candidate = `http://${trimmed}`;
  }

  try {
    const parsed = new URL(candidate);
    if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) return null;
    if (!parsed.hostname) return null;
    return candidate;
  } catch {
    return null;
  }
}

/**
 * Proxy URL for outbound requests: the live environment always wins, so a
 * user who changes their proxy in-shell is never overridden by a stale
 * snapshot from install time.
 */
export function resolveProxyUrl(env: Record<string, string | undefined> = process.env, path: string = proxyEnvPath): string | null {
  const ordered = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];
  for (const key of ordered) {
    const normalized = normalizeProxyUrl(env[key]);
    if (normalized) return normalized;
  }
  const saved = loadProxyEnv(path);
  for (const key of ordered) {
    const normalized = normalizeProxyUrl(saved[key]);
    if (normalized) return normalized;
  }
  return null;
}
