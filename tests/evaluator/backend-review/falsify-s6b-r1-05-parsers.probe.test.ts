import Database from "better-sqlite3";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectEvents } from "@/cli/collect";
import { defaultConfig } from "@/cli/config";
import { parseClaudeUsage } from "@/parsers/claude";
import { parseCodexUsage } from "@/parsers/codex";
import { parseKimiCodeUsage } from "@/parsers/kimicode";
import { parseOpenCodeUsage } from "@/parsers/opencode";

const cleanupCallbacks: Array<() => void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupCallbacks.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(() => {
  for (const fn of cleanupCallbacks.splice(0).reverse()) {
    fn();
  }
});

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("Falsification probes for S6b-R1-05", () => {
  it("shows corrupt bytes or SQLITE_BUSY lock in opencode.db ARE caught inside parseOpenCodeUsage, whereas unreadable (EACCES / SQLITE_CANTOPEN) throws uncaught", () => {
    // 1. Corrupt bytes: new Database() succeeds; db.prepare() throws SQLITE_NOTADB inside try/catch
    const corruptHome = makeTempDir("falsify-oc-corrupt-");
    const corruptDir = join(corruptHome, ".local", "share", "opencode");
    mkdirSync(corruptDir, { recursive: true });
    writeFileSync(join(corruptDir, "opencode.db"), "corrupt-not-sqlite-header");
    const corruptRes = parseOpenCodeUsage({ homeDir: corruptHome, projectRoots: [] });
    expect(corruptRes.events).toHaveLength(0);
    expect(corruptRes.warnings.some((w) => w.includes("Failed to read OpenCode database"))).toBe(true);

    // 2. Exclusive lock: new Database() succeeds; db.prepare() throws SQLITE_BUSY inside try/catch
    const lockedHome = makeTempDir("falsify-oc-locked-");
    const lockedDir = join(lockedHome, ".local", "share", "opencode");
    mkdirSync(lockedDir, { recursive: true });
    const lockedDbPath = join(lockedDir, "opencode.db");
    const writer = new Database(lockedDbPath);
    writer.exec("CREATE TABLE message (id TEXT); BEGIN EXCLUSIVE;");
    try {
      const lockedRes = parseOpenCodeUsage({ homeDir: lockedHome, projectRoots: [] });
      expect(lockedRes.events).toHaveLength(0);
      expect(lockedRes.warnings.some((w) => w.includes("Failed to read OpenCode database"))).toBe(true);
    } finally {
      writer.exec("ROLLBACK;");
      writer.close();
    }

    // 3. Unreadable file (chmod 000 -> SQLITE_CANTOPEN): throws uncaught at new Database() before try/catch
    const eaccesHome = makeTempDir("falsify-oc-eacces-");
    const eaccesDir = join(eaccesHome, ".local", "share", "opencode");
    mkdirSync(eaccesDir, { recursive: true });
    const eaccesDbPath = join(eaccesDir, "opencode.db");
    writeFileSync(eaccesDbPath, "");
    chmodSync(eaccesDbPath, 0o000);
    cleanupCallbacks.push(() => {
      try {
        chmodSync(eaccesDbPath, 0o600);
      } catch {
        // ignore
      }
    });

    // If running as non-root (uid !== 0), SQLITE_CANTOPEN is thrown uncaught
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      expect(() => parseOpenCodeUsage({ homeDir: eaccesHome, projectRoots: [] })).toThrow(/unable to open database file/i);
    }
  });

  it("reproduces S6b-R1-05: unguarded fs calls in claude, codex, and kimicode throw uncaught on unreadable session files", () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) return;

    // Claude: valid file + unreadable file
    const claudeHome = makeTempDir("falsify-claude-");
    const claudeProj = join(claudeHome, ".claude", "projects", "proj-a");
    mkdirSync(claudeProj, { recursive: true });
    writeFileSync(
      join(claudeProj, "good.jsonl"),
      JSON.stringify({
        type: "assistant",
        uuid: "u1",
        timestamp: "2026-12-06T00:00:00.000Z",
        message: { id: "m1", role: "assistant", model: "claude-sonnet-4-6", usage: { input_tokens: 10, output_tokens: 5 } },
      }) + "\n"
    );
    const badClaude = join(claudeProj, "unreadable.jsonl");
    writeFileSync(badClaude, "{}\n");
    chmodSync(badClaude, 0o000);
    cleanupCallbacks.push(() => chmodSync(badClaude, 0o600));
    expect(() => parseClaudeUsage({ homeDir: claudeHome, projectRoots: [] })).toThrow(/EACCES/);

    // Codex: unreadable rollout file
    const codexHome = makeTempDir("falsify-codex-");
    const codexDir = join(codexHome, ".codex", "sessions");
    mkdirSync(codexDir, { recursive: true });
    const badCodex = join(codexDir, "rollout.jsonl");
    writeFileSync(badCodex, "{}\n");
    chmodSync(badCodex, 0o000);
    cleanupCallbacks.push(() => chmodSync(badCodex, 0o600));
    expect(() => parseCodexUsage({ homeDir: codexHome, projectRoots: [] })).toThrow(/EACCES/);

    // KimiCode: unreadable wire.jsonl
    const kimiHome = makeTempDir("falsify-kimi-");
    const kimiAgentDir = join(kimiHome, ".kimi-code", "sessions", "sess-1", "agents", "main");
    mkdirSync(kimiAgentDir, { recursive: true });
    const badKimi = join(kimiAgentDir, "wire.jsonl");
    writeFileSync(badKimi, "{}\n");
    chmodSync(badKimi, 0o000);
    cleanupCallbacks.push(() => chmodSync(badKimi, 0o600));
    expect(() => parseKimiCodeUsage({ homeDir: kimiHome, projectRoots: [] })).toThrow(/EACCES/);
  });

  it("reproduces S6b-R1-05: collectEvents aborts and discards valid claude/codex events when opencode.db cannot be opened", () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) return;

    const fakeHome = makeTempDir("falsify-collect-");
    const claudeProj = join(fakeHome, ".claude", "projects", "proj-a");
    mkdirSync(claudeProj, { recursive: true });
    writeFileSync(
      join(claudeProj, "sess.jsonl"),
      JSON.stringify({
        type: "assistant",
        uuid: "u1",
        timestamp: "2026-12-06T00:00:00.000Z",
        message: { id: "m1", role: "assistant", model: "claude-sonnet-4-6", usage: { input_tokens: 100, output_tokens: 50 } },
      }) + "\n"
    );

    const ocDir = join(fakeHome, ".local", "share", "opencode");
    mkdirSync(ocDir, { recursive: true });
    const ocDb = join(ocDir, "opencode.db");
    writeFileSync(ocDb, "");
    chmodSync(ocDb, 0o000);
    cleanupCallbacks.push(() => chmodSync(ocDb, 0o600));

    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      const cfg = defaultConfig();
      cfg.projectRoots = [];
      expect(() => collectEvents(cfg)).toThrow(/unable to open database file/i);
    } finally {
      process.env.HOME = prevHome;
    }
  });
});
