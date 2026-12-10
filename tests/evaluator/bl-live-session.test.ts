/**
 * Independent Evaluator verification & adversarial probes for
 * BL-LIVE-SESSION (Batch 7, F001-F005).
 *
 * 100% shallow-clone-safe and CRLF-safe:
 * - Never invokes `git log` / `git diff <sha>..HEAD`
 * - Normalizes disk reads with `.replace(/\r\n/g, "\n")`
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_FEATURE_VERSION,
  MIN_AGENT_FEATURE_VERSION,
  MIN_LIVE_SESSION_AGENT_FEATURE_VERSION
} from "@/shared/agent-feature-version";
import {
  HARNESS_LIVE_EVENT_KINDS,
  LIVE_RETENTION_DAYS,
  LIVE_SESSION_ACTIVE_MS,
  MAX_LIVE_RING_BUFFER,
  classifyLiveSessionState,
  mergeLiveTimeline,
  sanitizeLiveEventDetail,
  sanitizeLiveEventValue
} from "@/shared/harness-live";
import {
  HARNESS_RELAY_AGENT_FEATURE_VERSION_HEADER,
  HARNESS_RELAY_AGENT_RELEASE_VERSION_HEADER
} from "@/shared/harness-relay-identity";
import { parseSessionEventsPayload, persistHarnessSessionEvents } from "@/server/harness-session-events";
import { defaultConfig, type TokenizerConfig } from "@/cli/config";
import { runHarnessCommand } from "@/cli/harness-command";
import { diffHarnessLiveEvents, reportHarnessLiveSession } from "@/cli/harness-live";

const ROOT = resolve(__dirname, "..", "..");
const tempDirs: string[] = [];
const mockedIds = new Set<string>();

function readRepoFile(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), "utf8").replace(/\r\n/g, "\n");
}

function mockModule(id: string, factory: () => Record<string, unknown> | Promise<Record<string, unknown>>) {
  mockedIds.add(id);
  vi.doMock(id, factory);
}

function flattenKeys(obj: unknown, prefix = ""): string[] {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) out.push(...flattenKeys(v, p));
    else out.push(p);
  }
  return out.sort();
}

function makeTranslator(locale: "en" | "zh-CN", namespace: string) {
  const bundle = JSON.parse(readRepoFile(`messages/${locale}.json`)) as Record<string, unknown>;
  const resolvePath = (root: unknown, path: string): unknown =>
    path.split(".").reduce<unknown>((node, part) => {
      if (node && typeof node === "object" && part in (node as Record<string, unknown>)) {
        return (node as Record<string, unknown>)[part];
      }
      return undefined;
    }, root);
  const base = resolvePath(bundle, namespace);
  const t = (key: string, values?: Record<string, unknown>): string => {
    const raw = resolvePath(base, key);
    if (typeof raw !== "string") throw new Error(`Missing i18n key ${namespace}.${key}`);
    return raw.replace(/\{(\w+)\}/g, (_m, k: string) => String(values?.[k] ?? ""));
  };
  t.has = (key: string): boolean => typeof resolvePath(base, key) === "string";
  return t;
}

afterEach(() => {
  for (const id of mockedIds) {
    vi.doUnmock(id);
  }
  mockedIds.clear();
  vi.restoreAllMocks();
  vi.resetModules();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createHarnessGitRepo(repoName = "demo"): string {
  const root = mkdtempSync(join(tmpdir(), "eval-live-session-"));
  tempDirs.push(root);
  const repoDir = join(root, repoName);
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "eval@example.test"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Evaluator"], { cwd: repoDir });
  execFileSync("git", ["remote", "add", "origin", `https://github.com/acme/${repoName}.git`], { cwd: repoDir });
  writeFileSync(join(repoDir, "harness-rules.md"), "# Harness Rules\n");
  writeFileSync(
    join(repoDir, "progress.json"),
    JSON.stringify({
      status: "building",
      current_sprint: "BL-TEST",
      fix_rounds: 0,
      features: [{ id: "F001", status: "in_progress", title: "Live feature" }]
    })
  );
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "feat: initial harness state"], { cwd: repoDir });
  return root;
}

// ---------------------------------------------------------------------------
// 1. Adversarial Injection & Credential Redaction Vectors (F001 & F002)
// ---------------------------------------------------------------------------
describe("BL-LIVE-SESSION adversarial sanitizer & endpoint redaction probes", () => {
  const ADVERSARIAL_VECTORS: ReadonlyArray<[string, string]> = [
    ["PKCS8 private key header", "-----BEGIN PRIVATE KEY-----MIIEvQIBADANBgkqhkiG9w0B"],
    ["RSA private key header", "-----BEGIN RSA PRIVATE KEY-----MIIEowIBAAKCAQEA"],
    ["Bearer header token", "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig"],
    ["Bearer bare value", "Bearer super_secret_token_12345"],
    ["GitHub classic ghp_ token", "pushed with ghp_1234567890abcdefghijklmnop"],
    ["GitHub fine-grained github_pat_ token", "pushed with github_pat_11ABCDEF1234567890_abcdefghijklmnopqrstuvwxyz123456"],
    ["sk- API secret token", "key sk-proj1234567890abcdefghijklmnop"],
    ["stdout raw-channel prefix", "stdout: secret process output"],
    ["stderr raw-channel prefix", "stderr: stack trace with secret"],
    ["logs raw-channel prefix", "logs: full agent transcript"],
    ["env raw-channel prefix", "env: DATABASE_URL=postgres://secret"],
    ["macOS local filesystem path", "read /Users/alice/secret/.env"],
    ["Linux home filesystem path", "copied from /home/bob/.ssh/id_ed25519"],
    ["Windows local filesystem path", "opened C:\\Users\\alice\\secrets.txt"],
    ["NUL control character", "hello\u0000world"],
    ["Basic auth header", "Authorization: Basic dXNlcjpwYXNzd29yZA=="],
    ["AWS AKIA access key", "key AKIAIOSFODNN7EXAMPLE leaked"],
    ["Slack xoxb token", "hook xoxb-12345678901-abcdef123456"],
    ["file:// URI path", "open file:///Users/alice/.ssh/config"],
    ["Windows UNC path", "read \\\\corp-fs\\secrets\\keys.txt"]
  ];

  it.each(ADVERSARIAL_VECTORS)(
    "CLI sanitizer scrubs %s to null across detail and bounded value fields",
    (_label, vector) => {
      expect(sanitizeLiveEventDetail(vector)).toBeNull();
      expect(sanitizeLiveEventValue(vector)).toBeNull();
    }
  );

  it.each(ADVERSARIAL_VECTORS)(
    "POST /api/harness/session-events rejects %s with HTTP 400 sensitive_summary_data",
    async (_label, vector) => {
      const authenticateDeviceToken = vi.fn().mockResolvedValue({
        id: "tok-1",
        userId: "user-1",
        deviceId: "dev-1"
      });
      const withHarnessRelayIdentity = vi.fn();

      mockModule("@/server/auth", () => ({
        authenticateDeviceToken,
        unauthorized: () => Response.json({ error: "unauthorized" }, { status: 401 })
      }));
      mockModule("@/server/harness-relay-identity", async () => {
        const actual = await vi.importActual<typeof import("@/server/harness-relay-identity")>(
          "@/server/harness-relay-identity"
        );
        return { ...actual, withHarnessRelayIdentity };
      });

      const { POST } = await import("../../app/api/harness/session-events/route");

      const req = new NextRequest("http://localhost/api/harness/session-events", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer dtok_eval",
          [HARNESS_RELAY_AGENT_RELEASE_VERSION_HEADER]: "1.8.0",
          [HARNESS_RELAY_AGENT_FEATURE_VERSION_HEADER]: "10"
        },
        body: JSON.stringify({
          projects: [
            {
              repoKey: "github.com/acme/demo",
              events: [
                {
                  seq: 1,
                  kind: "head_advance",
                  occurredAt: "2026-12-09T10:00:00.000Z",
                  detail: vector
                }
              ]
            }
          ]
        })
      });

      const res = await POST(req);
      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toMatchObject({ code: "sensitive_summary_data" });
      expect(withHarnessRelayIdentity).not.toHaveBeenCalled();
    }
  );

  it("rejects sensitive vectors in non-detail persisted fields (batch, feature, fromValue, toValue)", async () => {
    const authenticateDeviceToken = vi.fn().mockResolvedValue({
      id: "tok-1",
      userId: "user-1",
      deviceId: "dev-1"
    });
    const withHarnessRelayIdentity = vi.fn();
    mockModule("@/server/auth", () => ({
      authenticateDeviceToken,
      unauthorized: () => Response.json({ error: "unauthorized" }, { status: 401 })
    }));
    mockModule("@/server/harness-relay-identity", async () => {
      const actual = await vi.importActual<typeof import("@/server/harness-relay-identity")>(
        "@/server/harness-relay-identity"
      );
      return { ...actual, withHarnessRelayIdentity };
    });

    const { POST } = await import("../../app/api/harness/session-events/route");
    for (const field of ["batch", "feature", "fromValue", "toValue"] as const) {
      for (const badValue of [
        "/Users/alice/secret",
        "github_pat_11ABCDEF1234567890_abcdefghijklmnopqrstuvwxyz123456",
        "bad\u0000val"
      ]) {
        const req = new NextRequest("http://localhost/api/harness/session-events", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer dtok_eval",
            [HARNESS_RELAY_AGENT_RELEASE_VERSION_HEADER]: "1.8.0",
            [HARNESS_RELAY_AGENT_FEATURE_VERSION_HEADER]: "10"
          },
          body: JSON.stringify({
            projects: [
              {
                repoKey: "github.com/acme/demo",
                events: [
                  {
                    seq: 1,
                    kind: "feature_status_change",
                    occurredAt: "2026-12-09T10:00:00.000Z",
                    [field]: badValue
                  }
                ]
              }
            ]
          })
        });
        const res = await POST(req);
        expect(res.status).toBe(400);
        await expect(res.json()).resolves.toMatchObject({ code: "sensitive_summary_data" });
      }
    }
    expect(withHarnessRelayIdentity).not.toHaveBeenCalled();
  });

  it("diffHarnessLiveEvents scrubs github_pat_ and NUL bytes in headSubject/gateDetail to null without dropping events", () => {
    const t0 = new Date("2026-12-09T10:00:00.000Z");
    const first = diffHarnessLiveEvents(
      null,
      {
        repoKey: "github.com/acme/demo",
        name: "demo",
        batch: "B1",
        headSha: "a".repeat(40),
        headSubject: "init",
        gateId: null,
        gateKind: null,
        gateDetail: null,
        haltCondition: null,
        haltDetail: null,
        features: []
      },
      t0
    );
    const t1 = new Date("2026-12-09T10:01:00.000Z");
    const second = diffHarnessLiveEvents(
      first.nextCursor,
      {
        repoKey: "github.com/acme/demo",
        name: "demo",
        batch: "B1",
        headSha: "b".repeat(40),
        headSubject: "fix: leak github_pat_11ABCDEF1234567890_abcdefghijklmnopqrstuvwxyz123456",
        gateId: "gate-1",
        gateKind: "phase_advance",
        gateDetail: "bad\u0000gate",
        haltCondition: null,
        haltDetail: null,
        features: []
      },
      t1
    );
    expect(second.events.map((e) => e.kind)).toEqual(["gate_raised", "head_advance"]);
    expect(second.events[0].detail).toBeNull();
    expect(second.events[1].detail).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 2. Endpoint Bounds, Auth, Capability Gate, Ring Buffer & Retention (F002)
// ---------------------------------------------------------------------------
describe("BL-LIVE-SESSION endpoint contracts, bounds, isolation & ring buffer", () => {
  it("enforces >64KB -> 413, unknown fields -> 400 unknown_field, unsupported status_change kind -> 400, fv<10 & missing fv -> 409", async () => {
    const authenticateDeviceToken = vi.fn().mockResolvedValue({
      id: "tok-1",
      userId: "user-1",
      deviceId: "dev-1"
    });
    const withHarnessRelayIdentity = vi.fn();
    mockModule("@/server/auth", () => ({
      authenticateDeviceToken,
      unauthorized: () => Response.json({ error: "unauthorized" }, { status: 401 })
    }));
    mockModule("@/server/harness-relay-identity", async () => {
      const actual = await vi.importActual<typeof import("@/server/harness-relay-identity")>(
        "@/server/harness-relay-identity"
      );
      return { ...actual, withHarnessRelayIdentity };
    });

    const { POST } = await import("../../app/api/harness/session-events/route");

    const buildReq = (body: string, headers: Record<string, string>) =>
      new NextRequest("http://localhost/api/harness/session-events", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer dtok_eval",
          ...headers
        },
        body
      });

    const validHeaders = {
      [HARNESS_RELAY_AGENT_RELEASE_VERSION_HEADER]: "1.8.0",
      [HARNESS_RELAY_AGENT_FEATURE_VERSION_HEADER]: "10"
    };

    // Missing fv header -> 409 agent_upgrade_required
    const missingFv = await POST(buildReq(JSON.stringify({ projects: [] }), {}));
    expect(missingFv.status).toBe(409);
    await expect(missingFv.json()).resolves.toMatchObject({ code: "agent_upgrade_required" });

    // fv < 10 -> 409 agent_upgrade_required
    const lowFv = await POST(
      buildReq(JSON.stringify({ projects: [] }), {
        [HARNESS_RELAY_AGENT_RELEASE_VERSION_HEADER]: "1.7.0",
        [HARNESS_RELAY_AGENT_FEATURE_VERSION_HEADER]: "9"
      })
    );
    expect(lowFv.status).toBe(409);
    await expect(lowFv.json()).resolves.toMatchObject({ code: "agent_upgrade_required" });

    // > 64KB -> 413
    const over64k = await POST(buildReq(JSON.stringify({ projects: [], pad: "a".repeat(66_000) }), validHeaders));
    expect(over64k.status).toBe(413);
    await expect(over64k.json()).resolves.toMatchObject({ code: "payload_too_large" });

    // Unknown top-level field -> 400 unknown_field
    const unknownTop = await POST(buildReq(JSON.stringify({ projects: [], extra: 1 }), validHeaders));
    expect(unknownTop.status).toBe(400);
    await expect(unknownTop.json()).resolves.toMatchObject({ code: "unknown_field" });

    // Unknown project field -> 400 unknown_field
    const unknownProject = await POST(
      buildReq(JSON.stringify({ projects: [{ repoKey: "github.com/acme/demo", events: [], rogue: true }] }), validHeaders)
    );
    expect(unknownProject.status).toBe(400);
    await expect(unknownProject.json()).resolves.toMatchObject({ code: "unknown_field" });

    // Unknown event field -> 400 unknown_field
    const unknownEvent = await POST(
      buildReq(
        JSON.stringify({
          projects: [
            {
              repoKey: "github.com/acme/demo",
              events: [{ seq: 1, kind: "batch_change", occurredAt: "2026-12-09T10:00:00.000Z", rawLog: "nope" }]
            }
          ]
        }),
        validHeaders
      )
    );
    expect(unknownEvent.status).toBe(400);
    await expect(unknownEvent.json()).resolves.toMatchObject({ code: "unknown_field" });

    // Unsupported status_change kind -> 400 invalid_event_kind (preventing HarnessTransition duplication)
    const dupStatusChange = await POST(
      buildReq(
        JSON.stringify({
          projects: [
            {
              repoKey: "github.com/acme/demo",
              events: [{ seq: 1, kind: "status_change", occurredAt: "2026-12-09T10:00:00.000Z" }]
            }
          ]
        }),
        validHeaders
      )
    );
    expect(dupStatusChange.status).toBe(400);
    await expect(dupStatusChange.json()).resolves.toMatchObject({ code: "invalid_event_kind" });

    expect(withHarnessRelayIdentity).not.toHaveBeenCalled();
  });

  it("enforces cross-tenant isolation, keepalive liveSessionAt, seq skipDuplicates, 201st lowest-seq eviction & 14-day retention pruning", async () => {
    type Row = {
      id: string;
      userId: string;
      harnessProjectId: string;
      seq: bigint;
      kind: string;
      occurredAt: Date;
    };
    const projects = [
      { id: "hp-a", userId: "user-a", deviceId: "dev-a", repoKey: "github.com/acme/alpha", liveSessionAt: null as Date | null },
      { id: "hp-b", userId: "user-b", deviceId: "dev-b", repoKey: "github.com/acme/beta", liveSessionAt: null as Date | null }
    ];
    let rows: Row[] = [];
    let nextId = 0;

    const tx = {
      harnessProject: {
        findFirst: vi.fn(async ({ where }: { where: { deviceId: string; userId: string; repoKey: string } }) => {
          const hit = projects.find(
            (p) => p.deviceId === where.deviceId && p.userId === where.userId && p.repoKey === where.repoKey
          );
          return hit ? { id: hit.id } : null;
        }),
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: { liveSessionAt: Date } }) => {
          const hit = projects.find((p) => p.id === where.id);
          if (hit) hit.liveSessionAt = data.liveSessionAt;
          return hit;
        })
      },
      harnessSessionEvent: {
        createMany: vi.fn(async ({ data }: { data: Array<Omit<Row, "id">>; skipDuplicates?: boolean }) => {
          let count = 0;
          for (const item of data) {
            if (rows.some((r) => r.harnessProjectId === item.harnessProjectId && r.seq === item.seq)) continue;
            nextId += 1;
            rows.push({ id: `row-${nextId}`, ...item });
            count += 1;
          }
          return { count };
        }),
        deleteMany: vi.fn(
          async ({
            where
          }: {
            where: { harnessProjectId?: string; userId?: string; occurredAt?: { lt: Date }; id?: { in: string[] } };
          }) => {
            const before = rows.length;
            rows = rows.filter((r) => {
              if (where.userId && r.userId !== where.userId) return true;
              if (where.harnessProjectId && r.harnessProjectId !== where.harnessProjectId) return true;
              if (where.occurredAt?.lt) return !(r.occurredAt.getTime() < where.occurredAt.lt.getTime());
              if (where.id?.in) return !where.id.in.includes(r.id);
              return false;
            });
            return { count: before - rows.length };
          }
        ),
        findMany: vi.fn(
          async ({ where, skip = 0 }: { where: { harnessProjectId: string; userId: string }; skip?: number }) =>
            rows
              .filter((r) => r.harnessProjectId === where.harnessProjectId && r.userId === where.userId)
              .sort((a, b) => (a.seq > b.seq ? -1 : a.seq < b.seq ? 1 : 0))
              .slice(skip)
              .map((r) => ({ id: r.id }))
        )
      }
    };

    const t0 = new Date("2026-12-01T00:00:00.000Z");
    const keepalive = await persistHarnessSessionEvents(
      tx as never,
      { userId: "user-a", deviceId: "dev-a" },
      parseSessionEventsPayload({
        projects: [
          { repoKey: "github.com/acme/alpha", events: [] },
          { repoKey: "github.com/acme/beta", events: [{ seq: 999, kind: "batch_change", occurredAt: t0.toISOString() }] }
        ]
      }),
      t0
    );
    expect(keepalive).toEqual({
      acceptedProjects: 1,
      skippedProjects: 1,
      insertedEvents: 0,
      prunedExpired: 0,
      prunedOverflow: 0
    });
    expect(projects[0].liveSessionAt).toEqual(t0);
    expect(projects[1].liveSessionAt).toBeNull();
    expect(rows).toHaveLength(0);

    // Seed an event just older than 14 days (14d + 1ms) and an event exactly at 14d boundary
    const tWrite = new Date("2026-12-20T00:00:00.000Z");
    const expiredAt = new Date(tWrite.getTime() - LIVE_RETENTION_DAYS * 86_400_000 - 1);
    const boundaryAt = new Date(tWrite.getTime() - LIVE_RETENTION_DAYS * 86_400_000);
    rows.push(
      { id: "old-1", userId: "user-a", harnessProjectId: "hp-a", seq: BigInt(1), kind: "batch_change", occurredAt: expiredAt },
      { id: "bnd-2", userId: "user-a", harnessProjectId: "hp-a", seq: BigInt(2), kind: "batch_change", occurredAt: boundaryAt }
    );

    // Push 200 fresh events (seq 100..299); total non-expired = 201 -> seq 2 evicted as lowest seq, old-1 pruned as expired
    for (let start = 100; start < 300; start += 20) {
      await persistHarnessSessionEvents(
        tx as never,
        { userId: "user-a", deviceId: "dev-a" },
        parseSessionEventsPayload({
          projects: [
            {
              repoKey: "github.com/acme/alpha",
              events: Array.from({ length: 20 }, (_, idx) => ({
                seq: start + idx,
                kind: "head_advance",
                occurredAt: tWrite.toISOString()
              }))
            }
          ]
        }),
        tWrite
      );
    }

    // Replay seq 299 -> skipDuplicates yields 0 inserted
    const replay = await persistHarnessSessionEvents(
      tx as never,
      { userId: "user-a", deviceId: "dev-a" },
      parseSessionEventsPayload({
        projects: [
          {
            repoKey: "github.com/acme/alpha",
            events: [{ seq: 299, kind: "head_advance", occurredAt: tWrite.toISOString() }]
          }
        ]
      }),
      tWrite
    );
    expect(replay.insertedEvents).toBe(0);
    expect(rows).toHaveLength(MAX_LIVE_RING_BUFFER);
    const seqs = rows.map((r) => Number(r.seq)).sort((a, b) => a - b);
    expect(seqs[0]).toBe(100);
    expect(seqs.at(-1)).toBe(299);
    expect(seqs).not.toContain(1);
    expect(seqs).not.toContain(2);
  });
});

// ---------------------------------------------------------------------------
// 3. CLI Default-OFF, 404 Non-Blocking Sync & --status JSON Contract (F001)
// ---------------------------------------------------------------------------
describe("BL-LIVE-SESSION CLI default-OFF, 404 soft issue & --status contract", () => {
  it("default-OFF sends ZERO HTTP requests even inside full runHarnessSync against a real git repo", async () => {
    const projectRoot = createHarnessGitRepo("proj-a");
    const fetchCalls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      fetchCalls.push(url);
      if (url.includes("/api/harness/report")) {
        return new Response(JSON.stringify({ ok: true, projects: 1 }), { status: 200 });
      }
      if (url.includes("/api/harness/mode-intents")) {
        return new Response(JSON.stringify({ intents: [] }), { status: 200 });
      }
      if (url.includes("/api/harness/decisions")) {
        return new Response(JSON.stringify({ decisions: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "unexpected endpoint" }), { status: 500 });
    });

    const stateStore: Record<string, unknown> = {};
    mockModule("@/cli/fetch", () => ({ agentFetch: fetchMock }));
    mockModule("@/cli/config", async () => {
      const actual = await vi.importActual<typeof import("@/cli/config")>("@/cli/config");
      return {
        ...actual,
        readCredentials: () => ({ deviceToken: "dtok_eval" }),
        readState: () => stateStore,
        updateState: (patch: Record<string, unknown>) => Object.assign(stateStore, patch)
      };
    });

    const { runHarnessSync } = await import("../../src/cli/harness");
    const cfg: TokenizerConfig = {
      ...defaultConfig(),
      serverUrl: "https://console.example.test",
      projectRoots: [projectRoot]
    };
    const res = await runHarnessSync(cfg);

    expect(res.reported).toBe(1);
    expect(res.liveProjects).toBe(0);
    expect(res.liveEvents).toBe(0);
    expect(fetchCalls.some((u) => u.includes("/api/harness/session-events"))).toBe(false);

    // Direct call with explicit disabled flag also performs 0 HTTP requests
    const zeroFetch = vi.fn();
    const disabledRes = await reportHarnessLiveSession(
      { ...cfg, liveSession: { enabled: false } },
      { fetchFn: zeroFetch as never }
    );
    expect(disabledRes).toEqual({ sentProjects: 0, sentEvents: 0, skippedLive: [], issues: [] });
    expect(zeroFetch).not.toHaveBeenCalled();
  });

  it("404 on /api/harness/session-events records a soft live_session issue without blocking core harness sync", async () => {
    const projectRoot = createHarnessGitRepo("proj-b");
    const stateStore: Record<string, unknown> = {};
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("/api/harness/report")) {
        return new Response(JSON.stringify({ ok: true, projects: 1 }), { status: 200 });
      }
      if (url.includes("/api/harness/mode-intents")) {
        return new Response(JSON.stringify({ intents: [] }), { status: 200 });
      }
      if (url.includes("/api/harness/decisions")) {
        return new Response(JSON.stringify({ decisions: [] }), { status: 200 });
      }
      if (url.includes("/api/harness/steering/relay")) {
        return new Response(JSON.stringify({ projects: [] }), { status: 200 });
      }
      if (url.includes("/api/harness/session-events")) {
        return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      }
      return new Response("unexpected", { status: 500 });
    });

    mockModule("@/cli/fetch", () => ({ agentFetch: fetchMock }));
    mockModule("@/cli/config", async () => {
      const actual = await vi.importActual<typeof import("@/cli/config")>("@/cli/config");
      return {
        ...actual,
        readCredentials: () => ({ deviceToken: "dtok_eval" }),
        readState: () => stateStore,
        updateState: (patch: Record<string, unknown>) => Object.assign(stateStore, patch)
      };
    });

    const { runHarnessSync } = await import("../../src/cli/harness");
    const res = await runHarnessSync({
      ...defaultConfig(),
      serverUrl: "https://console.example.test",
      projectRoots: [projectRoot],
      liveSession: { enabled: true }
    });

    expect(res.reported).toBe(1);
    expect(res.failed).toBe(0);
    expect(res.snapshot.status).toBe("degraded");
    expect(res.issues).toEqual([
      { operation: "live_session", project: null, code: "http_404", retryable: false }
    ]);
    expect(stateStore.liveSessionCursors).toBeUndefined();
  });

  it("keeps --status JSON contract intact and enforces 6 non-overlapping event kinds in diffHarnessLiveEvents", async () => {
    const snapshot = {
      attemptedAt: "2026-12-09T12:00:00.000Z",
      status: "success" as const,
      reported: 1,
      failed: 0,
      relayed: 0,
      modeIntents: 0,
      issues: []
    };
    const write = vi.fn();
    await runHarnessCommand(
      { status: true },
      {
        readConfig: () => defaultConfig(),
        discoverHarnessRepos: () => [],
        formatHarnessModeLine: () => "",
        runHarnessSync: async () => {
          throw new Error("must not run sync");
        },
        readHarnessSyncSnapshot: () => snapshot,
        write
      }
    );
    expect(JSON.parse(write.mock.calls[0][0])).toEqual(snapshot);

    expect(HARNESS_LIVE_EVENT_KINDS).toEqual([
      "feature_status_change",
      "gate_raised",
      "gate_cleared",
      "head_advance",
      "autonomy_halt",
      "batch_change"
    ]);

    const t0 = new Date("2026-12-09T12:00:00.000Z");
    const base = diffHarnessLiveEvents(
      null,
      {
        repoKey: "github.com/acme/demo",
        name: "demo",
        batch: "B1",
        headSha: "1".repeat(40),
        headSubject: "init",
        gateId: null,
        gateKind: null,
        gateDetail: null,
        haltCondition: null,
        haltDetail: null,
        features: [{ id: "F001", status: "pending", title: "Task 1" }]
      },
      t0
    );
    expect(base.events).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 4. Capability Version, Release Ledger, LiveView 4 States, i18n & Migration (F003/F004/F005)
// ---------------------------------------------------------------------------
describe("BL-LIVE-SESSION capability policy, LiveView states, i18n symmetry & additive migration invariants", () => {
  it("enforces AGENT_FEATURE_VERSION>=10, MIN_AGENT_FEATURE_VERSION=9, isDeviceOutdated(9)===false & symmetric 1.8.0+ release highlights", async () => {
    expect(AGENT_FEATURE_VERSION).toBeGreaterThanOrEqual(10);
    expect(MIN_AGENT_FEATURE_VERSION).toBe(9);
    expect(MIN_LIVE_SESSION_AGENT_FEATURE_VERSION).toBe(10);

    mockModule("@/server/db", () => ({ prisma: { device: { findMany: vi.fn() } } }));
    const { isDeviceOutdated } = await import("../../src/server/agent-version");
    expect(isDeviceOutdated(9)).toBe(false);
    expect(isDeviceOutdated(8)).toBe(true);

    const manifest = JSON.parse(readRepoFile("src/shared/agent-releases.json")) as {
      releases: Array<{
        version: string;
        released_on: string;
        agent_feature_version: number;
        highlights: { "zh-CN": string[]; en: string[] };
      }>;
    };
    const release180 = manifest.releases.find((r) => r.version === "1.8.0");
    expect(release180?.released_on).toBe("2026-12-09");
    expect(release180?.agent_feature_version).toBe(10);
    const latest = manifest.releases.at(-1);
    expect(latest?.agent_feature_version).toBeGreaterThanOrEqual(10);
    expect(latest?.highlights["zh-CN"].length).toBeGreaterThanOrEqual(3);
    expect(latest?.highlights.en.length).toBe(latest?.highlights["zh-CN"].length);
  });

  it("renders all 4 LiveView states (upgrade_required, not_enabled, live, idle) and merges HarnessTransition chronologically", async () => {
    const now = Date.UTC(2026, 11, 9, 15, 0, 0);
    expect(classifyLiveSessionState({ agentFeatureVersion: 9, liveSessionAt: new Date(now), nowMs: now })).toBe(
      "upgrade_required"
    );
    expect(classifyLiveSessionState({ agentFeatureVersion: 10, liveSessionAt: null, nowMs: now })).toBe("not_enabled");
    expect(
      classifyLiveSessionState({
        agentFeatureVersion: 10,
        liveSessionAt: new Date(now - LIVE_SESSION_ACTIVE_MS),
        nowMs: now
      })
    ).toBe("live");
    expect(
      classifyLiveSessionState({
        agentFeatureVersion: 10,
        liveSessionAt: new Date(now - LIVE_SESSION_ACTIVE_MS - 1),
        nowMs: now
      })
    ).toBe("idle");

    const merged = mergeLiveTimeline(
      [
        {
          id: "s-old",
          seq: BigInt(10),
          kind: "feature_status_change",
          batch: "B1",
          feature: "F001",
          fromValue: "pending",
          toValue: "completed",
          detail: "Finished F001",
          occurredAt: new Date("2026-12-09T14:00:00.000Z")
        },
        {
          id: "s-tie",
          seq: BigInt(20),
          kind: "gate_raised",
          batch: "B1",
          feature: null,
          fromValue: "gate-1",
          toValue: "phase_advance",
          detail: "Ready for verify",
          occurredAt: new Date("2026-12-09T14:05:00.000Z")
        }
      ],
      [
        {
          id: "t-tie",
          fromStatus: "building",
          toStatus: "verifying",
          fromBatch: "B1",
          toBatch: "B1",
          fixRounds: 0,
          headSha: "deadbeef1234567890",
          observedAt: new Date("2026-12-09T14:05:00.000Z")
        }
      ]
    );
    expect(merged.map((e) => [e.id, e.kind])).toEqual([
      ["session:s-tie", "gate_raised"],
      ["transition:t-tie", "status_change"],
      ["session:s-old", "feature_status_change"]
    ]);

    (globalThis as unknown as { React: typeof React }).React = React;
    mockModule("next-intl/server", () => ({
      getTranslations: async (ns: string) => makeTranslator("en", ns)
    }));

    const { LiveView } = await import("../../app/harness/[id]/views");
    const baseProject = {
      id: "hp-1",
      name: "tokenizer",
      repoKey: "github.com/acme/tokenizer",
      status: "building",
      batch: "BL-LIVE-SESSION",
      fixRounds: 0,
      completedCount: 4,
      totalCount: 5,
      headSha: null,
      signoff: null,
      dashboardUrl: null,
      autonomyStatus: null,
      lastHaltCondition: null,
      lastHaltDetail: null,
      features: [],
      modes: null,
      reportedAt: null,
      liveSessionAt: null as Date | null,
      createdAt: new Date(),
      updatedAt: new Date(),
      device: {
        id: "dev-1",
        name: "Mac",
        hostname: "mac",
        platform: "darwin",
        lastSeenAt: null,
        agentVersion: "1.8.0",
        agentFeatureVersion: 9
      },
      project: null,
      gates: [],
      modeIntents: [],
      dispatchRuns: [],
      transitions: [],
      batchArchives: [],
      sessionEvents: []
    };

    const s1 = renderToStaticMarkup(await LiveView({ project: baseProject as never, timezone: "UTC", nowMs: now }));
    expect(s1).toContain("Agent upgrade required");

    const s2 = renderToStaticMarkup(
      await LiveView({
        project: { ...baseProject, device: { ...baseProject.device, agentFeatureVersion: 10 } } as never,
        timezone: "UTC",
        nowMs: now
      })
    );
    expect(s2).toContain("Opt-in disabled");

    const s3 = renderToStaticMarkup(
      await LiveView({
        project: {
          ...baseProject,
          liveSessionAt: new Date(now - 30_000),
          device: { ...baseProject.device, agentFeatureVersion: 10 },
          transitions: [
            {
              id: "t1",
              fromStatus: "building",
              toStatus: "verifying",
              fromBatch: "BL-LIVE-SESSION",
              toBatch: "BL-LIVE-SESSION",
              fixRounds: 0,
              headSha: "abcdef123456",
              observedAt: new Date(now - 20_000)
            }
          ]
        } as never,
        timezone: "UTC",
        nowMs: now
      })
    );
    expect(s3).toContain(">LIVE<");
    expect(s3).toContain("Phase mirror");

    const s4 = renderToStaticMarkup(
      await LiveView({
        project: {
          ...baseProject,
          liveSessionAt: new Date(now - 5 * 60_000),
          device: { ...baseProject.device, agentFeatureVersion: 10 }
        } as never,
        timezone: "UTC",
        nowMs: now
      })
    );
    expect(s4).toContain(">Idle<");
  });

  it("verifies en.json/zh-CN.json symmetry, purely additive migration SQL (CRLF-normalized), and §6/§8 architectural boundaries", () => {
    const en = JSON.parse(readRepoFile("messages/en.json"));
    const zh = JSON.parse(readRepoFile("messages/zh-CN.json"));
    expect(flattenKeys(en)).toEqual(flattenKeys(zh));

    const sql = readRepoFile("prisma/migrations/20261209100000_add_harness_session_events/migration.sql");
    expect(sql).toContain('ALTER TABLE "HarnessProject" ADD COLUMN "liveSessionAt" TIMESTAMP(3);');
    expect(sql).toContain('CREATE TABLE "HarnessSessionEvent"');
    expect(sql).toContain('CREATE UNIQUE INDEX "HarnessSessionEvent_harnessProjectId_seq_key"');
    expect(sql).toContain('REFERENCES "User"("id") ON DELETE CASCADE');
    expect(sql).toContain('REFERENCES "HarnessProject"("id") ON DELETE CASCADE');
    expect(sql).not.toMatch(/\b(DROP|TRUNCATE|DELETE\s+FROM)\b/i);

    const reportRoute = readRepoFile("app/api/harness/report/route.ts");
    expect(reportRoute).not.toContain("liveSession");
    expect(reportRoute).not.toContain("sessionEvents");

    const spec = readRepoFile("docs/specs/BL-LIVE-SESSION-spec.md");
    expect(spec).toContain("v2 Raw Log Tail §6 Privacy Obligation Checklist");
    expect(spec).toContain("Dedicated separate ingestion endpoint");
    expect(spec).toContain("disk encryption at rest");
    expect(spec).toContain("Configurable retention TTL");
    expect(spec).toContain("credential-bearing system");
  });
});
