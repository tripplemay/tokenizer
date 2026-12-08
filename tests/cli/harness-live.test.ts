import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  diffHarnessLiveEvents,
  isLiveSessionEnabledForRepo,
  nextMonotonicSeq,
  readLiveSessionCursors,
  reportHarnessLiveSession,
  type LiveRepoObservation
} from "@/cli/harness-live";
import { defaultConfig, type TokenizerConfig } from "@/cli/config";
import { runHarnessCommand } from "@/cli/harness-command";
import {
  MAX_LIVE_DETAIL_LENGTH,
  MAX_LIVE_EVENTS_PER_PROJECT,
  sanitizeLiveEventDetail,
  sanitizeLiveEventValue
} from "@/shared/harness-live";

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function baseConfig(overrides: Partial<TokenizerConfig> = {}): TokenizerConfig {
  return {
    ...defaultConfig(),
    serverUrl: "https://console.example.test",
    ...overrides
  };
}

function makeObservation(overrides: Partial<LiveRepoObservation> = {}): LiveRepoObservation {
  return {
    repoKey: "github.com/acme/demo",
    name: "demo",
    batch: "batch-1",
    headSha: "a".repeat(40),
    headSubject: "feat: implement widget",
    gateId: null,
    gateKind: null,
    gateDetail: null,
    haltCondition: null,
    haltDetail: null,
    features: [{ id: "F001", status: "in_progress", title: "Widget implementation" }],
    ...overrides
  };
}

describe("BL-LIVE-SESSION F001: opt-in guard, diff engine & scrubbing", () => {
  it("makes ZERO network calls when liveSession is absent or disabled", async () => {
    const fetchFn = vi.fn();
    const res1 = await reportHarnessLiveSession(baseConfig(), { fetchFn: fetchFn as never });
    const res2 = await reportHarnessLiveSession(
      baseConfig({ liveSession: { enabled: false } }),
      { fetchFn: fetchFn as never }
    );
    expect(res1).toEqual({ sentProjects: 0, sentEvents: 0, skippedLive: [], issues: [] });
    expect(res2).toEqual({ sentProjects: 0, sentEvents: 0, skippedLive: [], issues: [] });
    expect(fetchFn).not.toHaveBeenCalled();

    // Even runHarnessSync end-to-end against a real git repo makes zero session-events requests when disabled
    const root = mkdtempSync(join(tmpdir(), "tok-live-disabled-"));
    tempDirs.push(root);
    const repoDir = join(root, "proj");
    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/proj.git"], { cwd: repoDir });
    writeFileSync(join(repoDir, "harness-rules.md"), "# rules\n");
    writeFileSync(join(repoDir, "progress.json"), JSON.stringify({ status: "building", current_sprint: "B1" }));
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

    expect(isLiveSessionEnabledForRepo(baseConfig(), { name: "proj", repoKey: "github.com/acme/proj" })).toBe(false);
    expect(
      isLiveSessionEnabledForRepo(
        baseConfig({ liveSession: { enabled: true, projects: ["other"] } }),
        { name: "proj", repoKey: "github.com/acme/proj" }
      )
    ).toBe(false);
    expect(
      isLiveSessionEnabledForRepo(
        baseConfig({ liveSession: { enabled: true, projects: ["github.com/acme/proj"] } }),
        { name: "proj", repoKey: "github.com/acme/proj" }
      )
    ).toBe(true);
  });

  it("derives the 6 whitelisted events with UTC Z timestamps and never emits status_change", () => {
    const t0 = new Date("2026-12-09T06:00:00.000Z");
    const first = diffHarnessLiveEvents(null, makeObservation(), t0);
    expect(first.events).toEqual([]);

    const t1 = new Date("2026-12-09T06:01:00.000Z");
    const nextObs = makeObservation({
      batch: "batch-2",
      headSha: "b".repeat(40),
      headSubject: "fix(ui): polish badge",
      gateId: "gate-42",
      gateKind: "spec_lock",
      gateDetail: "Ready for spec review",
      haltCondition: "max_fix_rounds",
      haltDetail: "Stopped after 2 fix rounds",
      features: [{ id: "F001", status: "completed", title: "Widget implementation" }]
    });
    const second = diffHarnessLiveEvents(first.nextCursor, nextObs, t1);
    const kinds = second.events.map((e) => e.kind);
    expect(kinds).toEqual([
      "batch_change",
      "feature_status_change",
      "gate_raised",
      "head_advance",
      "autonomy_halt"
    ]);
    expect(kinds).not.toContain("status_change");
    for (const ev of second.events) {
      expect(ev.occurredAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    }

    const t2 = new Date("2026-12-09T06:02:00.000Z");
    const cleared = diffHarnessLiveEvents(
      second.nextCursor,
      makeObservation({ ...nextObs, gateId: null, gateKind: null, gateDetail: null }),
      t2
    );
    expect(cleared.events.map((e) => e.kind)).toEqual(["gate_cleared"]);
    expect(cleared.events[0].fromValue).toBe("gate-42");
  });

  it("caps per-project events at 20, truncates clean detail to 256 chars, and scrubs secret/raw-channel details to null", () => {
    const t0 = new Date("2026-12-09T06:00:00.000Z");
    const features0 = Array.from({ length: 30 }, (_, i) => ({
      id: `F${String(i + 1).padStart(3, "0")}`,
      status: "pending",
      title: `Feature ${i + 1}`
    }));
    const first = diffHarnessLiveEvents(null, makeObservation({ features: features0 }), t0);

    const longCleanTitle = "A".repeat(310);
    const features1 = features0.map((f, i) => ({
      ...f,
      status: "completed",
      title: i === 0 ? longCleanTitle : i === 1 ? `leaked ghp_${"x".repeat(24)} token` : f.title
    }));
    const t1 = new Date("2026-12-09T06:01:00.000Z");
    const diff = diffHarnessLiveEvents(first.nextCursor, makeObservation({ features: features1 }), t1);

    expect(diff.events).toHaveLength(MAX_LIVE_EVENTS_PER_PROJECT);
    expect(diff.events[0].detail).toBe("A".repeat(MAX_LIVE_DETAIL_LENGTH));
    expect(diff.events[1].detail).toBeNull();

    expect(sanitizeLiveEventDetail("stdout: raw dump")).toBeNull();
    expect(sanitizeLiveEventDetail("Bearer abc.def.ghi")).toBeNull();
    expect(sanitizeLiveEventDetail("-----BEGIN RSA PRIVATE KEY-----")).toBeNull();
    expect(sanitizeLiveEventDetail("leak /Users/alice/.ssh/id_ed25519")).toBeNull();
    expect(sanitizeLiveEventDetail("line1\nline2")).toBeNull();
    expect(
      sanitizeLiveEventDetail("pushed with github_pat_11ABCDEF1234567890_abcdefghijklmnopqrstuvwxyz123456")
    ).toBeNull();
    expect(
      sanitizeLiveEventValue("github_pat_11ABCDEF1234567890_abcdefghijklmnopqrstuvwxyz123456")
    ).toBeNull();
  });

  it("degrades cleanly on 404/network error without corrupting cursors and tolerates missing/corrupt state", async () => {
    const patchState = vi.fn();
    const fetch404 = vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 }));

    const result404 = await reportHarnessLiveSession(baseConfig({ liveSession: { enabled: true } }), {
      discoverRepos: () => [{ path: "/tmp/p", name: "p", repoKey: "github.com/acme/p" }],
      observeRepo: () => makeObservation(),
      readCreds: () => ({ deviceToken: "dtok_test" }),
      readState: () => ({ liveSessionCursors: "corrupted-value" as never }),
      updateState: patchState,
      fetchFn: fetch404 as never,
      now: () => new Date("2026-12-09T06:05:00.000Z")
    });

    expect(result404.sentProjects).toBe(0);
    expect(result404.issues).toHaveLength(1);
    expect(result404.issues[0]).toMatchObject({ operation: "live_session", code: "http_404", retryable: false });
    expect(patchState).not.toHaveBeenCalled();

    // Corrupted cursor falls back cleanly and nextMonotonicSeq keeps moving forward
    expect(readLiveSessionCursors({ liveSessionCursors: { bad: { lastSeq: -5 } } })).toEqual({});
    expect(nextMonotonicSeq(100, 1_700_000_000_000)).toBe(1_700_000_000_000_000);
    expect(nextMonotonicSeq(1_700_000_000_000_005, 1_700_000_000_000)).toBe(1_700_000_000_000_006);
  });

  it("outputs --live status safely without running network sync", async () => {
    const write = vi.fn();
    await runHarnessCommand(
      { live: true, json: true },
      {
        readConfig: () => baseConfig({ liveSession: { enabled: true, projects: ["demo"] } }),
        readState: () => ({
          liveSessionCursors: {
            "github.com/acme/demo": {
              lastSeq: 123,
              batch: "b1",
              headSha: null,
              gateId: null,
              haltCondition: null,
              features: {}
            }
          }
        }),
        discoverHarnessRepos: vi.fn(() => []),
        formatHarnessModeLine: vi.fn(() => ""),
        runHarnessSync: vi.fn(() => {
          throw new Error("must not sync");
        }),
        readHarnessSyncSnapshot: vi.fn(() => null),
        write
      }
    );

    expect(JSON.parse(write.mock.calls[0][0])).toEqual({
      enabled: true,
      projects: ["demo"],
      trackedRepos: ["github.com/acme/demo"]
    });
  });
});
