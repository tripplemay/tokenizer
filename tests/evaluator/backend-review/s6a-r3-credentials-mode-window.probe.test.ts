import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const state = vi.hoisted(() => ({
  homeDir: "",
  observedModeBeforeRestrict: null as number | null
}));

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return {
    ...actual,
    homedir: () => state.homeDir
  };
});

vi.mock("@/cli/file-permissions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/cli/file-permissions")>();
  return {
    ...actual,
    restrictToCurrentUser: (path: string, platform?: string) => {
      state.observedModeBeforeRestrict = statSync(path).mode & 0o777;
      return actual.restrictToCurrentUser(path, platform);
    }
  };
});

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("S6a-R3-02: writeCredentials publishes deviceToken world-readable before restrictToCurrentUser", () => {
  let prevUmask: number;

  beforeEach(() => {
    state.homeDir = mkdtempSync(join(tmpdir(), "tokenizer-s6a-r3-creds-"));
    state.observedModeBeforeRestrict = null;
    prevUmask = process.umask(0o022);
    vi.resetModules();
  });

  afterEach(() => {
    process.umask(prevUmask);
    rmSync(state.homeDir, { recursive: true, force: true });
  });

  it("reproduces S6a-R3-02: credentials.json exists on disk with group/other read bits (0644) prior to restrictToCurrentUser", async () => {
    const { credentialsPath, writeCredentials } = await import("@/cli/config");

    writeCredentials({ deviceToken: "tok_secret_probe_value" });

    // Before restrictToCurrentUser runs, writeFileAtomic published credentials.json with mode 0o644.
    expect(state.observedModeBeforeRestrict).toBe(0o644);
    expect((state.observedModeBeforeRestrict ?? 0) & 0o077).not.toBe(0);
    if (process.platform !== "win32") {
      expect(statSync(credentialsPath).mode & 0o777).toBe(0o600);
    }
  });
});
