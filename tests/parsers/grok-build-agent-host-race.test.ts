import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Stats } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyCursor } from "@/cli/cursor";
import { pathCacheKey } from "@/shared/path";

const raceState = vi.hoisted(() => ({
  targetFile: "",
  mode: "none" as "none" | "stat-change" | "symlink-swap",
  targetCalls: 0,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
      const pathArg = String(args[0]);
      const real = actual.lstatSync(...args) as Stats;
      if (raceState.targetFile && pathArg === raceState.targetFile) {
        raceState.targetCalls += 1;
        // Call 1 = discoverAgentHostUsageFiles, call 2 = preStat, call 3 = postStat.
        if (raceState.mode === "stat-change" && raceState.targetCalls === 3) {
          return Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
            mtimeMs: real.mtimeMs + 1000,
            size: real.size + 42,
          }) as Stats;
        }
        if (raceState.mode === "symlink-swap" && raceState.targetCalls === 2) {
          return Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
            isFile: () => false,
            isSymbolicLink: () => true,
          }) as Stats;
        }
      }
      return real;
    }) as typeof actual.lstatSync,
  };
});

const { parseGrokBuildUsage } = await import("@/parsers/grok-build");

const tempDirs: string[] = [];

function makeFixture(): { root: string; usageFile: string } {
  const root = mkdtempSync(join(tmpdir(), "tokenizer-grok-race-"));
  tempDirs.push(root);
  const sessionDir = join(root, ".grok", "agent-host", "sessions", "s-race");
  mkdirSync(sessionDir, { recursive: true });
  const usageFile = join(sessionDir, "usage.json");
  writeFileSync(
    usageFile,
    JSON.stringify({
      sessionId: "s-race",
      updatedAt: "2026-12-30T13:10:00.000Z",
      turns: [
        {
          turnId: "t-race-1",
          endedAt: "2026-12-30T13:10:00.000Z",
          inputTokens: 100,
          outputTokens: 20,
          primaryModelId: "grok-4.7",
        },
      ],
    })
  );
  return { root, usageFile };
}

afterEach(() => {
  raceState.targetFile = "";
  raceState.mode = "none";
  raceState.targetCalls = 0;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseGrokBuildUsage agent-host stat stability", () => {
  it("warns and leaves cursor unadvanced when preStat and postStat differ (with and without cursor)", () => {
    const { root, usageFile } = makeFixture();
    raceState.targetFile = usageFile;
    raceState.mode = "stat-change";

    const cursor = emptyCursor();
    const withCursor = parseGrokBuildUsage({ homeDir: root, projectRoots: [root], cursor });
    expect(withCursor.events).toHaveLength(1);
    expect(withCursor.warnings).toHaveLength(1);
    expect(withCursor.warnings[0]).toContain("changed while reading");
    expect(cursor.files[pathCacheKey(usageFile)]).toBeUndefined();

    // Without cursor, instability still emits a warning.
    raceState.targetCalls = 0;
    const withoutCursor = parseGrokBuildUsage({ homeDir: root, projectRoots: [root] });
    expect(withoutCursor.events).toHaveLength(1);
    expect(withoutCursor.warnings).toHaveLength(1);
    expect(withoutCursor.warnings[0]).toContain("changed while reading");

    // Once stable, next tick records the exact preStat snapshot.
    raceState.mode = "none";
    raceState.targetCalls = 0;
    const settled = parseGrokBuildUsage({ homeDir: root, projectRoots: [root], cursor });
    expect(settled.warnings).toEqual([]);
    expect(settled.events).toHaveLength(1);
    expect(cursor.files[pathCacheKey(usageFile)]).toBeDefined();
  });

  it("warns, skips reading, and leaves cursor unadvanced if file is swapped to a symlink after discovery", () => {
    const { root, usageFile } = makeFixture();
    raceState.targetFile = usageFile;
    raceState.mode = "symlink-swap";

    const cursor = emptyCursor();
    const res = parseGrokBuildUsage({ homeDir: root, projectRoots: [root], cursor });
    expect(res.events).toEqual([]);
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toContain("Skipped non-regular");
    expect(cursor.files[pathCacheKey(usageFile)]).toBeUndefined();
  });
});
