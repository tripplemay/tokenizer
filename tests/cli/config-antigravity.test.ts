import * as React from "react";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SourcePill } from "../../app/_components/source-pill";

(globalThis as Record<string, unknown>).React = React;

const mocks = vi.hoisted(() => ({
  homeDir: "",
  parseAntigravityUsage: vi.fn(() => ({ events: [], warnings: [] })),
}));

vi.mock("node:os", async () => {
  const actual = await vi.importActual<typeof import("node:os")>("node:os");
  return {
    ...actual,
    homedir: () => mocks.homeDir || actual.homedir(),
  };
});

vi.mock("@/parsers/antigravity", async () => {
  const actual = await vi.importActual<typeof import("@/parsers/antigravity")>("@/parsers/antigravity");
  return {
    ...actual,
    parseAntigravityUsage: mocks.parseAntigravityUsage,
  };
});

const tempDirs: string[] = [];

function setupTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "tokenizer-cfg-ag-"));
  tempDirs.push(dir);
  mocks.homeDir = dir;
  return dir;
}

afterEach(() => {
  mocks.parseAntigravityUsage.mockClear();
  mocks.homeDir = "";
  vi.resetModules();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Antigravity config, collector, and SourcePill wiring", () => {
  it("enables antigravity in defaultConfig and backfills legacy config files missing the key", async () => {
    const homeDir = setupTempHome();
    mkdirSync(join(homeDir, ".tokenizer"), { recursive: true });
    writeFileSync(
      join(homeDir, ".tokenizer", "config.json"),
      JSON.stringify({
        serverUrl: "https://token.vpanel.cc",
        projectRoots: [join(homeDir, "project")],
        sources: { claude: true, codex: true, opencode: true, aider: true, kimicode: true },
      }),
      "utf8"
    );

    const { defaultConfig, readConfig } = await import("@/cli/config");
    expect(defaultConfig().sources.antigravity).toBe(true);
    expect(readConfig().sources.antigravity).toBe(true);
  });

  it("invokes parseAntigravityUsage in collectEvents only when sources.antigravity is true", async () => {
    const homeDir = setupTempHome();
    const { collectEvents } = await import("@/cli/collect");

    collectEvents({
      serverUrl: "http://localhost:3000",
      projectRoots: [join(homeDir, "project")],
      sources: { claude: false, codex: false, opencode: false, aider: false, kimicode: false, antigravity: true },
    });
    expect(mocks.parseAntigravityUsage).toHaveBeenCalledTimes(1);

    mocks.parseAntigravityUsage.mockClear();
    collectEvents({
      serverUrl: "http://localhost:3000",
      projectRoots: [join(homeDir, "project")],
      sources: { claude: false, codex: false, opencode: false, aider: false, kimicode: false, antigravity: false },
    });
    expect(mocks.parseAntigravityUsage).not.toHaveBeenCalled();
  });

  it("renders sky badge styling for antigravity in SourcePill", () => {
    const html = renderToStaticMarkup(React.createElement(SourcePill, { source: "antigravity" }));
    expect(html).toContain("antigravity");
    expect(html).toContain("bg-sky-100");
    expect(html).toContain("text-sky-700");
  });
});
