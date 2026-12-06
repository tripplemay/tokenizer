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
  parseGrokBuildUsage: vi.fn(() => ({ events: [], warnings: [] })),
  parseCursorUsage: vi.fn(() => ({ events: [], warnings: [] })),
}));

vi.mock("node:os", async () => {
  const actual = await vi.importActual<typeof import("node:os")>("node:os");
  return {
    ...actual,
    homedir: () => mocks.homeDir || actual.homedir(),
  };
});

vi.mock("@/parsers/grok-build", async () => {
  const actual = await vi.importActual<typeof import("@/parsers/grok-build")>("@/parsers/grok-build");
  return {
    ...actual,
    parseGrokBuildUsage: mocks.parseGrokBuildUsage,
  };
});

vi.mock("@/parsers/cursor", async () => {
  const actual = await vi.importActual<typeof import("@/parsers/cursor")>("@/parsers/cursor");
  return {
    ...actual,
    parseCursorUsage: mocks.parseCursorUsage,
  };
});

const tempDirs: string[] = [];

function setupTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "tokenizer-cfg-grok-cursor-"));
  tempDirs.push(dir);
  mocks.homeDir = dir;
  return dir;
}

afterEach(() => {
  mocks.parseGrokBuildUsage.mockClear();
  mocks.parseCursorUsage.mockClear();
  mocks.homeDir = "";
  vi.resetModules();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Grok Build & Cursor config, collector, and SourcePill wiring", () => {
  it("enables grokBuild and cursor in defaultConfig and backfills legacy configs", async () => {
    const homeDir = setupTempHome();
    mkdirSync(join(homeDir, ".tokenizer"), { recursive: true });
    writeFileSync(
      join(homeDir, ".tokenizer", "config.json"),
      JSON.stringify({
        serverUrl: "https://token.vpanel.cc",
        projectRoots: [join(homeDir, "project")],
        sources: { claude: true, codex: true, opencode: true, aider: true, kimicode: true, antigravity: true },
      }),
      "utf8"
    );

    const { defaultConfig, readConfig } = await import("@/cli/config");
    expect(defaultConfig().sources.grokBuild).toBe(true);
    expect(defaultConfig().sources.cursor).toBe(true);
    const loaded = readConfig();
    expect(loaded.sources.grokBuild).toBe(true);
    expect(loaded.sources.cursor).toBe(true);
  });

  it("invokes parseGrokBuildUsage and parseCursorUsage only when enabled in collectEvents", async () => {
    const homeDir = setupTempHome();
    const { collectEvents } = await import("@/cli/collect");

    collectEvents({
      serverUrl: "http://localhost:3000",
      projectRoots: [join(homeDir, "project")],
      sources: {
        claude: false,
        codex: false,
        opencode: false,
        aider: false,
        kimicode: false,
        antigravity: false,
        grokBuild: true,
        cursor: false,
      },
    });
    expect(mocks.parseGrokBuildUsage).toHaveBeenCalledTimes(1);
    expect(mocks.parseCursorUsage).not.toHaveBeenCalled();

    mocks.parseGrokBuildUsage.mockClear();
    mocks.parseCursorUsage.mockClear();

    collectEvents({
      serverUrl: "http://localhost:3000",
      projectRoots: [join(homeDir, "project")],
      sources: {
        claude: false,
        codex: false,
        opencode: false,
        aider: false,
        kimicode: false,
        antigravity: false,
        grokBuild: false,
        cursor: true,
      },
    });
    expect(mocks.parseGrokBuildUsage).not.toHaveBeenCalled();
    expect(mocks.parseCursorUsage).toHaveBeenCalledTimes(1);
  });

  it("renders orange badge for grok-build and indigo badge for cursor in SourcePill", () => {
    const grokHtml = renderToStaticMarkup(React.createElement(SourcePill, { source: "grok-build" }));
    expect(grokHtml).toContain("grok-build");
    expect(grokHtml).toContain("bg-orange-100");
    expect(grokHtml).toContain("text-orange-700");

    const cursorHtml = renderToStaticMarkup(React.createElement(SourcePill, { source: "cursor" }));
    expect(cursorHtml).toContain("cursor");
    expect(cursorHtml).toContain("bg-indigo-100");
    expect(cursorHtml).toContain("text-indigo-700");
  });
});
