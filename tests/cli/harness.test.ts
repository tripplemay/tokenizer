import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.fn();
vi.mock("@/cli/fetch", () => ({ agentFetch: (...args: unknown[]) => fetchMock(...args) }));
vi.mock("../../src/cli/fetch", () => ({ agentFetch: (...args: unknown[]) => fetchMock(...args) }));

const credentialsMock = { deviceToken: "device-token" };
const stateMocks = vi.hoisted(() => ({ state: {} as Record<string, unknown>, updateState: vi.fn() }));
vi.mock("@/cli/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/cli/config")>();
  return {
    ...actual,
    readCredentials: () => credentialsMock,
    readState: () => stateMocks.state,
    updateState: (patch: Record<string, unknown>) => {
      stateMocks.state = { ...stateMocks.state, ...patch };
      stateMocks.updateState(patch);
    }
  };
});

import {
  applyHarnessDecisions,
  applyHarnessModeIntents,
  buildReport,
  discoverHarnessRepos,
  readHarnessModeIntentTrace,
  reportHarnessState,
  runHarnessSync
} from "@/cli/harness";
import { parseHarnessSyncSnapshot } from "@/shared/harness-health";
import { canonicalJson } from "@/server/harness-sign";
import { formatHarnessLogLines } from "@/cli/agent";
import { sign as edSign, createPrivateKey, generateKeyPairSync } from "node:crypto";
import { AGENT_FEATURE_VERSION } from "@/shared/agent-feature-version";
import { CURRENT_AGENT_RELEASE_VERSION } from "@/shared/agent-release-version";
import {
  HARNESS_RELAY_AGENT_FEATURE_VERSION_HEADER,
  HARNESS_RELAY_AGENT_RELEASE_VERSION_HEADER
} from "@/shared/harness-relay-identity";

let root: string;
let repo: string;
let privPem: string;

function git(args: string[], cwd = repo) {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function makeGate(id = "BL-042-verifying-done-w7") {
  return {
    id,
    kind: "phase_advance",
    raised_at: "2026-07-25T13:00:00Z",
    raised_by: "autodriver",
    batch: "BL-042",
    from_status: "verifying",
    to_status: "done",
    detail: "等人类批准",
    evidence: [],
    decision: null as unknown
  };
}

function writeProgress(gate: unknown) {
  writeFileSync(
    join(repo, "progress.json"),
    `${JSON.stringify({ status: "verifying", current_sprint: "BL-042", fix_rounds: 1, pending_gate: gate }, null, 2)}\n`
  );
}

function signedDecision(gateId: string, key = privPem) {
  const decision: Record<string, unknown> = {
    gate_id: gateId, action: "approve", by: "yixing@example.com",
    at: "2026-07-25T14:00:00Z", scope: { once: true }
  };
  decision.sig = edSign(null, Buffer.from(canonicalJson(decision), "utf8"), createPrivateKey(key)).toString("base64");
  return decision;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "harness-cli-"));
  repo = join(root, "myproject");
  mkdirSync(join(repo, ".claude", "console"), { recursive: true });
  git(["init", "-q", repo], root);
  git(["config", "user.email", "t@t"]);
  git(["config", "user.name", "t"]);
  git(["remote", "add", "origin", "https://github.com/acme/myproject.git"]);

  const keyPair = generateKeyPairSync("ed25519");
  privPem = keyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  writeFileSync(
    join(repo, ".claude/console/console.pub"),
    keyPair.publicKey.export({ type: "spki", format: "pem" }).toString()
  );

  writeFileSync(join(repo, "harness-rules.md"), "# harness\n");
  writeFileSync(join(repo, "harness.json"), `${JSON.stringify({ framework: {}, project: { name: "myproject" } }, null, 2)}\n`);
  writeFileSync(
    join(repo, "features.json"),
    JSON.stringify({ features: [
      { id: "F001", status: "completed", executor: "generator" },
      { id: "F002", status: "completed", executor: "generator" },
      { id: "F003", status: "pending", executor: "generator" }
    ] })
  );
  writeProgress(makeGate());
  git(["add", "-A"]);
  git(["commit", "-qm", "init"]);
  fetchMock.mockReset();
  stateMocks.state = {};
  stateMocks.updateState.mockReset();
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const config = () => ({ serverUrl: "https://example.test", projectRoots: [root], sources: {} }) as never;

function mockDecisions(decisions: unknown[]) {
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({ decisions }) });
}

/** 分别桩住两个端点 —— 上报与中继必须能各自失败，才测得出「一步失败不拖住另一步」。 */
function mockRoutes(options: { reportOk?: boolean; decisions?: unknown[] }) {
  fetchMock.mockImplementation(async (url: unknown, init?: { method?: string }) => {
    if (String(url).includes("/api/harness/report")) {
      return options.reportOk === false
        ? { ok: false, status: 500, text: async () => "server exploded" }
        : { ok: true, json: async () => ({ ok: true, harnessProjectId: "project-1" }) };
    }
    if (String(url).includes("/api/harness/mode-intents/relay")) {
      return init?.method === "POST"
        ? { ok: true, status: 200 }
        : { ok: true, text: async () => JSON.stringify({ intents: [] }) };
    }
    if (String(url).includes("/api/harness/steering/relay")) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ projects: [] }) };
    }
    return { ok: true, json: async () => ({ decisions: options.decisions ?? [] }) };
  });
}

function signedModeIntent(expectedHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim()) {
  const payload = {
    intent_id: "intent-mode-1",
    repo_key: "github.com/acme/myproject",
    expected_head_sha: expectedHead,
    desired: { execution: { profile: "fast", role_assignments: null }, autonomy: { enabled: false } },
    issued_by: "owner@example.test",
    issued_at: "2026-07-27T11:00:00.000Z",
    intent_expires_at: "2099-07-28T12:00:00.000Z"
  };
  return {
    projectId: "project-1",
    repoKey: "github.com/acme/myproject",
    intent: {
      ...payload,
      sig: edSign(null, Buffer.from(canonicalJson(payload), "utf8"), createPrivateKey(privPem)).toString("base64")
    }
  };
}

/** 在同一个 projectRoots 下再造一个 harness 项目（无待批闸门）。 */
function makeSecondRepo(name: string) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  git(["init", "-q", dir], root);
  git(["config", "user.email", "t@t"], dir);
  git(["config", "user.name", "t"], dir);
  writeFileSync(join(dir, "harness-rules.md"), "# harness\n");
  writeFileSync(join(dir, "progress.json"), `${JSON.stringify({ status: "building", pending_gate: null }, null, 2)}\n`);
  git(["add", "-A"], dir);
  git(["commit", "-qm", "init"], dir);
  return dir;
}

describe("discoverHarnessRepos", () => {
  it("同时有 progress.json 与 harness-rules.md 才算 harness 项目", () => {
    expect(discoverHarnessRepos(config())).toHaveLength(1);
    rmSync(join(repo, "harness-rules.md"));
    expect(discoverHarnessRepos(config())).toHaveLength(0);
  });

  it("uses a stable opaque key for local-only repos without leaking the root into the report", () => {
    git(["remote", "remove", "origin"]);
    const second = makeSecondRepo("second-local-project");
    const firstRepo = discoverHarnessRepos(config()).find((candidate) => candidate.name === "myproject")!;
    const secondRepo = discoverHarnessRepos(config()).find((candidate) => candidate.name === "second-local-project")!;

    expect(firstRepo.repoKey).toMatch(/^local:sha256:[0-9a-f]{64}$/);
    expect(discoverHarnessRepos(config()).find((candidate) => candidate.name === "myproject")?.repoKey).toBe(firstRepo.repoKey);
    expect(secondRepo.repoKey).toMatch(/^local:sha256:[0-9a-f]{64}$/);
    expect(secondRepo.repoKey).not.toBe(firstRepo.repoKey);

    const serializedReport = JSON.stringify(buildReport(firstRepo));
    expect(serializedReport).not.toContain(root);
    expect(serializedReport).not.toContain(repo);
  });
});

describe("buildReport", () => {
  it("从 features.json 统计完成度，并带上待批闸门", () => {
    const body = buildReport(discoverHarnessRepos(config())[0])!;
    expect(body.agent).toEqual({
      releaseVersion: CURRENT_AGENT_RELEASE_VERSION,
      featureVersion: AGENT_FEATURE_VERSION
    });
    expect(body.state.completed).toBe(2);
    expect(body.state.total).toBe(3);
    expect(body.state.fixRounds).toBe(1);
    expect(body.state.headSha).toMatch(/^[0-9a-f]{40}$/);
    expect(body.gate).toEqual({
      id: "BL-042-verifying-done-w7",
      kind: "phase_advance",
      raised_at: "2026-07-25T13:00:00Z",
      raised_by: "autodriver",
      batch: "BL-042",
      from_status: "verifying",
      to_status: "done",
      detail: "等人类批准",
      evidence: []
    });
    expect(body.gate).not.toHaveProperty("decision");
  });

  it("待批闸门只上报 API 白名单字段", () => {
    writeProgress({ ...makeGate(), local_only: "must-not-leave-device" });
    const gate = buildReport(discoverHarnessRepos(config())[0])!.gate;
    expect(gate).not.toHaveProperty("decision");
    expect(gate).not.toHaveProperty("local_only");
  });

  it("已有决策的闸门不再上报 —— 服务端记录为准，防本机旧副本覆盖", () => {
    writeProgress({ ...makeGate(), decision: { action: "approve" } });
    expect(buildReport(discoverHarnessRepos(config())[0])!.gate).toBeNull();
  });
});

describe("mode intent report ACK", () => {
  it("sends the running Agent identity on every device-driven Harness relay request", async () => {
    const mode = signedModeIntent();
    fetchMock.mockImplementation(async (url: unknown, init?: { method?: string }) => {
      const path = String(url);
      if (path.includes("/api/harness/report")) {
        return { ok: true, json: async () => ({ harnessProjectId: "project-1" }) };
      }
      if (path.includes("/api/harness/mode-intents/relay")) {
        return init?.method === "POST"
          ? { ok: true, status: 200 }
          : { ok: true, text: async () => JSON.stringify({ intents: [mode] }) };
      }
      if (path.includes("/api/harness/steering/relay")) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ projects: [] }) };
      }
      return { ok: true, json: async () => ({ decisions: [] }) };
    });

    const result = await runHarnessSync(config());

    expect(result.reported).toBe(1);
    expect(result.stagedIntents).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    for (const [, init] of fetchMock.mock.calls) {
      expect((init as { headers?: Record<string, string> }).headers).toMatchObject({
        [HARNESS_RELAY_AGENT_RELEASE_VERSION_HEADER]: CURRENT_AGENT_RELEASE_VERSION,
        [HARNESS_RELAY_AGENT_FEATURE_VERSION_HEADER]: String(AGENT_FEATURE_VERSION)
      });
    }
  });

  it("reports progress.mode_intent as applied and sends the identical applied ACK", async () => {
    writeFileSync(
      join(repo, "progress.json"),
      `${JSON.stringify({
        status: "building",
        current_sprint: "BL-NEXT",
        pending_gate: null,
        mode_intent: {
          intent_id: "intent-mode-1",
          applied_batch: "BL-NEXT",
          applied_at: "2026-07-27T12:00:00.000Z"
        }
      }, null, 2)}\n`
    );
    git(["commit", "-qam", "applied mode"]);
    const posted: unknown[] = [];
    fetchMock.mockImplementation(async (url: unknown, init?: { method?: string; body?: string }) => {
      if (String(url).includes("/api/harness/report")) {
        return { ok: true, json: async () => ({ harnessProjectId: "project-1" }) };
      }
      if (String(url).includes("/api/harness/mode-intents/relay") && init?.method === "POST") {
        posted.push(JSON.parse(init.body ?? "null"));
        return { ok: false, status: 503 };
      }
      throw new Error("unexpected endpoint");
    });

    const result = await reportHarnessState(config());
    expect(result.reported).toBe(1);
    expect(result.skippedReports).toEqual([]);
    expect(result.skippedAppliedAcks).toHaveLength(1);
    expect(posted).toEqual([{
      projectId: "project-1",
      intentId: "intent-mode-1",
      status: "applied",
      appliedAt: "2026-07-27T12:00:00.000Z",
      appliedBatch: "BL-NEXT"
    }]);
  });
});

describe("applyHarnessDecisions", () => {
  it("签名有效时写入并提交", async () => {
    mockDecisions([{ repoKey: discoverHarnessRepos(config())[0].repoKey, gate_id: "BL-042-verifying-done-w7",
      decision: signedDecision("BL-042-verifying-done-w7") }]);
    const result = await applyHarnessDecisions(config());
    expect(result.applied).toBe(1);
    const written = JSON.parse(readFileSync(join(repo, "progress.json"), "utf8"));
    expect(written.pending_gate.decision.by).toBe("yixing@example.com");
    expect(execFileSync("git", ["log", "-1", "--format=%s"], { cwd: repo, encoding: "utf8" }))
      .toContain("chore(gate): relay");
  });

  it("does not route an unbound legacy gate relay onto the current repository", async () => {
    mockDecisions([{
      repoKey: "git@GITHUB.com:acme/myproject.git",
      gate_id: "BL-042-verifying-done-w7",
      decision: signedDecision("BL-042-verifying-done-w7")
    }]);

    const result = await applyHarnessDecisions(config());

    expect(result.applied).toBe(0);
    expect(result.issues).toContainEqual(expect.objectContaining({ code: "repo_not_found", retryable: false }));
    expect(JSON.parse(readFileSync(join(repo, "progress.json"), "utf8")).pending_gate.decision).toBeNull();
  });

  it("fails closed when the signed decision wrapper matches multiple local repositories", async () => {
    const second = makeSecondRepo("same-remote");
    git(["remote", "add", "origin", "git@github.com:acme/myproject.git"], second);
    mockDecisions([{
      repoKey: "github.com/acme/myproject",
      gate_id: "BL-042-verifying-done-w7",
      decision: signedDecision("BL-042-verifying-done-w7")
    }]);

    const result = await applyHarnessDecisions(config());

    expect(result.applied).toBe(0);
    expect(result.skipped[0]).toContain("多个相同 repoKey");
    expect(result.issues).toContainEqual(expect.objectContaining({ code: "repo_identity_ambiguous", retryable: false }));
    expect(JSON.parse(readFileSync(join(repo, "progress.json"), "utf8")).pending_gate.decision).toBeNull();
  });

  it("🔴 签名无效一律不写 —— 否则任何能调这个 API 的东西都能伪造批准", async () => {
    const forged = signedDecision("BL-042-verifying-done-w7");
    forged.by = "attacker";            // 载荷改了，签名没跟着改
    mockDecisions([{ repoKey: discoverHarnessRepos(config())[0].repoKey, gate_id: "BL-042-verifying-done-w7", decision: forged }]);
    const result = await applyHarnessDecisions(config());
    expect(result.applied).toBe(0);
    expect(result.skipped[0]).toContain("验签失败");
    expect(JSON.parse(readFileSync(join(repo, "progress.json"), "utf8")).pending_gate.decision).toBeNull();
  });

  it("仓库缺 console.pub 时拒绝写入（无法验证来源，宁可卡住）", async () => {
    rmSync(join(repo, ".claude/console/console.pub"));
    mockDecisions([{ repoKey: discoverHarnessRepos(config())[0].repoKey, gate_id: "BL-042-verifying-done-w7",
      decision: signedDecision("BL-042-verifying-done-w7") }]);
    expect((await applyHarnessDecisions(config())).applied).toBe(0);
  });

  it("陈旧批准不得解锁另一个闸门（gate id 不匹配即跳过）", async () => {
    writeProgress(makeGate("BL-043-another-gate-w1"));
    git(["commit", "-qam", "new gate"]);
    mockDecisions([{ repoKey: discoverHarnessRepos(config())[0].repoKey, gate_id: "BL-042-verifying-done-w7",
      decision: signedDecision("BL-042-verifying-done-w7") }]);
    const result = await applyHarnessDecisions(config());
    expect(result.applied).toBe(0);
    expect(result.skipped[0]).toContain("不匹配");
  });

  it("progress.json 有未提交改动时本轮不写，避免与状态机打架", async () => {
    writeProgress({ ...makeGate(), detail: "机器正在写" });   // 脏工作区
    mockDecisions([{ repoKey: discoverHarnessRepos(config())[0].repoKey, gate_id: "BL-042-verifying-done-w7",
      decision: signedDecision("BL-042-verifying-done-w7") }]);
    const result = await applyHarnessDecisions(config());
    expect(result.applied).toBe(0);
    expect(result.skipped[0]).toContain("未提交改动");
  });

  it("某个项目上报失败不中断其余项目", async () => {
    makeSecondRepo("other");
    let calls = 0;
    fetchMock.mockImplementation(async (url: unknown) => {
      if (!String(url).includes("/api/harness/report")) return { ok: true, json: async () => ({ decisions: [] }) };
      calls += 1;
      return calls === 1
        ? { ok: false, status: 500, text: async () => "server exploded" }
        : { ok: true, json: async () => ({ ok: true }) };
    });
    const result = await runHarnessSync(config());
    expect(calls).toBe(2);                       // 第一个失败后仍然试了第二个
    expect(result.reported).toBe(1);
    expect(result.skippedReports).toHaveLength(1);
  });

  it("🔴 上报整体失败也不拖住闸门中继 —— 人在网页上批了，机器必须还能拿到", async () => {
    mockRoutes({
      reportOk: false,
      decisions: [{ repoKey: discoverHarnessRepos(config())[0].repoKey, gate_id: "BL-042-verifying-done-w7",
        decision: signedDecision("BL-042-verifying-done-w7") }]
    });
    const result = await runHarnessSync(config());
    expect(result.reported).toBe(0);
    expect(result.skippedReports[0]).toContain("上报失败");
    expect(result.applied).toBe(1);
    expect(JSON.parse(readFileSync(join(repo, "progress.json"), "utf8")).pending_gate.decision.action).toBe("approve");
  });

  it("report、mode-intent 与 gate relay 三步各自失败隔离，且 mode staging 先于 gate commit", async () => {
    const mode = signedModeIntent();
    const decision = signedDecision("BL-042-verifying-done-w7");
    const calls: string[] = [];
    fetchMock.mockImplementation(async (url: unknown, init?: { method?: string; body?: string }) => {
      const path = String(url);
      if (path.includes("/api/harness/report")) {
        calls.push("report");
        throw new Error("report unavailable");
      }
      if (path.includes("/api/harness/mode-intents/relay")) {
        if (init?.method === "POST") {
          calls.push(`mode-ack:${JSON.parse(init.body ?? "{}").status}`);
          return { ok: true, status: 200 };
        }
        calls.push("mode-get");
        return { ok: true, text: async () => JSON.stringify({ intents: [mode] }) };
      }
      if (path.includes("/api/harness/steering/relay")) {
        calls.push("steering-get");
        return { ok: true, status: 200, text: async () => JSON.stringify({ projects: [] }) };
      }
      calls.push("gate-get");
      return {
        ok: true,
        json: async () => ({
          decisions: [{
            repoKey: "github.com/acme/myproject",
            gate_id: "BL-042-verifying-done-w7",
            decision
          }]
        })
      };
    });

    const result = await runHarnessSync(config());
    expect(result.reported).toBe(0);
    expect(result.stagedIntents).toBe(1);
    expect(result.applied).toBe(1);
    expect(calls).toEqual(["report", "mode-get", "mode-ack:staged", "gate-get", "steering-get"]);
    expect(JSON.parse(readFileSync(join(repo, "harness.json"), "utf8")).project.mode_defaults.intent.intent_id)
      .toBe("intent-mode-1");
    expect(JSON.parse(readFileSync(join(repo, "progress.json"), "utf8")).pending_gate.decision.action)
      .toBe("approve");
  });

  it.each(["mode", "gate"] as const)("%s relay 失败不阻塞另外两步", async (failedStep) => {
    const mode = signedModeIntent();
    const decision = signedDecision("BL-042-verifying-done-w7");
    fetchMock.mockImplementation(async (url: unknown, init?: { method?: string }) => {
      const path = String(url);
      if (path.includes("/api/harness/report")) {
        return { ok: true, json: async () => ({ harnessProjectId: "project-1" }) };
      }
      if (path.includes("/api/harness/mode-intents/relay")) {
        if (init?.method === "POST") return { ok: true, status: 200 };
        if (failedStep === "mode") throw new Error("mode relay unavailable");
        return { ok: true, text: async () => JSON.stringify({ intents: [mode] }) };
      }
      if (failedStep === "gate") throw new Error("gate relay unavailable");
      return {
        ok: true,
        json: async () => ({
          decisions: [{
            repoKey: "github.com/acme/myproject",
            gate_id: "BL-042-verifying-done-w7",
            decision
          }]
        })
      };
    });

    const result = await runHarnessSync(config());
    expect(result.reported).toBe(1);
    expect(result.stagedIntents).toBe(failedStep === "mode" ? 0 : 1);
    expect(result.applied).toBe(failedStep === "gate" ? 0 : 1);
  });

  it("本机闸门已有决策时不覆盖", async () => {
    writeProgress({ ...makeGate(), decision: { gate_id: "BL-042-verifying-done-w7", action: "reject", by: "someone", at: "t" } });
    git(["commit", "-qam", "already decided"]);
    mockDecisions([{ repoKey: discoverHarnessRepos(config())[0].repoKey, gate_id: "BL-042-verifying-done-w7",
      decision: signedDecision("BL-042-verifying-done-w7") }]);
    const result = await applyHarnessDecisions(config());
    expect(result.applied).toBe(0);
    expect(JSON.parse(readFileSync(join(repo, "progress.json"), "utf8")).pending_gate.decision.action).toBe("reject");
  });
});

describe("structured Harness sync health", () => {
  it("applies the exact HTTP retryability matrix", async () => {
    for (const [status, retryable] of [[408, true], [429, true], [500, true], [503, true], [400, false], [404, false]] as const) {
      fetchMock.mockImplementation(async (url: unknown) => {
        const path = String(url);
        if (path.includes("/api/harness/report")) return { ok: false, status };
        if (path.includes("/api/harness/mode-intents/relay")) {
          return { ok: true, text: async () => JSON.stringify({ intents: [] }) };
        }
        return { ok: true, json: async () => ({ decisions: [] }) };
      });
      const result = await runHarnessSync(config());
      expect(result.issues[0]).toMatchObject({ code: `http_${status}`, retryable });
    }
  });

  it("classifies safe server codes and never retains response bodies in the snapshot", async () => {
    fetchMock.mockImplementation(async (url: unknown) => {
      const path = String(url);
      if (path.includes("/api/harness/report")) {
        return {
          ok: false,
          status: 429,
          json: async () => ({ code: "quota_exhausted", detail: "Bearer secret at /Users/alice/private?token=x" })
        };
      }
      if (path.includes("/api/harness/mode-intents/relay")) {
        return { ok: true, text: async () => JSON.stringify({ intents: [] }) };
      }
      if (path.includes("/api/harness/steering/relay")) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ projects: [] }) };
      }
      return { ok: true, json: async () => ({ decisions: [] }) };
    });

    const result = await runHarnessSync(config());
    expect(result.snapshot).toMatchObject({ status: "failed", reported: 0, failed: 1 });
    expect(result.issues).toEqual([{
      operation: "report",
      project: "myproject",
      code: "quota_exhausted",
      retryable: true
    }]);
    const serialized = JSON.stringify(result.snapshot);
    expect(serialized).not.toContain("Bearer secret");
    expect(serialized).not.toContain("/Users/alice");
    expect(stateMocks.updateState).toHaveBeenCalledWith({ harness: result.snapshot });
  });

  it("falls back to http status when a response code is not normalized", async () => {
    fetchMock.mockImplementation(async (url: unknown) => {
      const path = String(url);
      if (path.includes("/api/harness/report")) {
        return { ok: false, status: 400, json: async () => ({ code: "token=secret&path=/tmp/private" }) };
      }
      if (path.includes("/api/harness/mode-intents/relay")) {
        return { ok: true, text: async () => JSON.stringify({ intents: [] }) };
      }
      return { ok: true, json: async () => ({ decisions: [] }) };
    });

    const result = await runHarnessSync(config());
    expect(result.issues[0]).toMatchObject({ code: "http_400", retryable: false });
    expect(JSON.stringify(result.snapshot)).not.toContain("secret");
    expect(JSON.stringify(result.snapshot)).not.toContain("/tmp/private");
  });

  it("classifies timeouts for all independent subchains without short-circuiting", async () => {
    const timeout = Object.assign(new Error("Bearer raw-secret /absolute/path"), { name: "TimeoutError" });
    fetchMock.mockRejectedValue(timeout);

    const result = await runHarnessSync(config());
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(result.snapshot.status).toBe("failed");
    expect(result.issues.map((issue) => issue.operation)).toEqual(["report", "mode_intent", "relay", "steering"]);
    expect(result.issues.every((issue) => issue.code === "timeout" && issue.retryable)).toBe(true);
    expect(JSON.stringify(result.snapshot)).not.toContain("raw-secret");
    expect(JSON.stringify(result.snapshot)).not.toContain("/absolute/path");
  });

  it("caps structured issues at 20 while retaining the full failed-project count", async () => {
    for (let index = 0; index < 22; index += 1) makeSecondRepo(`other-${index}`);
    fetchMock.mockImplementation(async (url: unknown) => {
      const path = String(url);
      if (path.includes("/api/harness/report")) return { ok: false, status: 500 };
      if (path.includes("/api/harness/mode-intents/relay")) {
        return { ok: true, text: async () => JSON.stringify({ intents: [] }) };
      }
      return { ok: true, json: async () => ({ decisions: [] }) };
    });

    const result = await runHarnessSync(config());
    expect(result.failed).toBe(23);
    expect(result.issues).toHaveLength(20);
    expect(result.snapshot.issues).toHaveLength(20);
  });

  it("writes idle, success, degraded, and failed snapshots from actual outcomes", async () => {
    fetchMock.mockImplementation(async (url: unknown) => {
      if (String(url).includes("/api/harness/mode-intents/relay")) {
        return { ok: true, text: async () => JSON.stringify({ intents: [] }) };
      }
      return { ok: true, json: async () => ({ decisions: [] }) };
    });
    const emptyConfig = {
      serverUrl: "https://example.test",
      projectRoots: [join(root, "missing")],
      sources: {}
    } as never;
    expect((await runHarnessSync(emptyConfig)).snapshot.status).toBe("idle");

    mockRoutes({ reportOk: true, decisions: [] });
    expect((await runHarnessSync(config())).snapshot.status).toBe("success");

    mockRoutes({
      reportOk: false,
      decisions: [{
        repoKey: discoverHarnessRepos(config())[0].repoKey,
        gate_id: "BL-042-verifying-done-w7",
        decision: signedDecision("BL-042-verifying-done-w7")
      }]
    });
    expect((await runHarnessSync(config())).snapshot.status).toBe("degraded");

    fetchMock.mockRejectedValue(new TypeError("network body must not persist"));
    expect((await runHarnessSync(config())).snapshot.status).toBe("failed");
  });

  it("deduplicates unchanged issue details and logs recovery", async () => {
    fetchMock.mockImplementation(async (url: unknown) => {
      const path = String(url);
      if (path.includes("/api/harness/report")) return { ok: false, status: 400 };
      if (path.includes("/api/harness/mode-intents/relay")) {
        return { ok: true, text: async () => JSON.stringify({ intents: [] }) };
      }
      if (path.includes("/api/harness/steering/relay")) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ projects: [] }) };
      }
      return { ok: true, json: async () => ({ decisions: [] }) };
    });
    const first = await runHarnessSync(config());
    const second = await runHarnessSync(config());
    expect(formatHarnessLogLines(first).some((line) => line.startsWith("harness issue"))).toBe(true);
    expect(formatHarnessLogLines(second).some((line) => line.startsWith("harness issue"))).toBe(false);

    mockRoutes({ reportOk: true, decisions: [] });
    const recovered = await runHarnessSync(config());
    expect(formatHarnessLogLines(recovered)).toContain("harness issues recovered");
  });
});

describe("mode intent delivery retry grace and durable local trace", () => {
  it("keeps retrying diverged head_mismatch across rounds without failed ACK and recovers cleanly when fast-forwarded", async () => {
    const baseHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    const baseBranch = execFileSync("git", ["branch", "--show-current"], { cwd: repo, encoding: "utf8" }).trim();
    const mode = signedModeIntent(baseHead);
    // Move HEAD onto a diverged orphan branch so ticks 1..2 hit retryable head_mismatch
    git(["checkout", "--orphan", "temp-diverged"]);
    git(["commit", "-qm", "diverged"]);

    const postedAcks: Array<{ status: string; failureCode?: string }> = [];
    fetchMock.mockImplementation(async (url: unknown, init?: { method?: string; body?: string }) => {
      const path = String(url);
      if (path.includes("/api/harness/report")) {
        return { ok: true, json: async () => ({ harnessProjectId: "project-1" }) };
      }
      if (path.includes("/api/harness/mode-intents/relay")) {
        if (init?.method === "POST") {
          postedAcks.push(JSON.parse(init.body ?? "{}"));
          return { ok: true, status: 200 };
        }
        return { ok: true, text: async () => JSON.stringify({ intents: [mode] }) };
      }
      return { ok: true, json: async () => ({ decisions: [] }) };
    });

    const tick1 = await runHarnessSync(config());
    expect(tick1.stagedIntents).toBe(0);
    expect(postedAcks).toEqual([]);
    expect(tick1.issues).toContainEqual({
      operation: "mode_intent",
      project: "myproject",
      code: "head_mismatch",
      retryable: true
    });
    expect(parseHarnessSyncSnapshot(stateMocks.state.harness)).toEqual(tick1.snapshot);
    expect(readHarnessModeIntentTrace()).toEqual([
      expect.objectContaining({
        intentId: "intent-mode-1",
        projectId: "project-1",
        code: "head_mismatch",
        attempts: 1,
        terminal: false
      })
    ]);

    const tick2 = await runHarnessSync(config());
    expect(tick2.stagedIntents).toBe(0);
    expect(postedAcks).toEqual([]);
    expect(readHarnessModeIntentTrace()[0]).toMatchObject({ attempts: 2, terminal: false });

    // Switch back to base commit branch with an unrelated fast-forward commit; tick 3 recovers & stages
    git(["checkout", "-q", baseBranch || baseHead]);
    writeFileSync(join(repo, "ff.txt"), "fast-forward\n");
    git(["add", "ff.txt"]);
    git(["commit", "-qm", "fast-forward unrelated"]);

    const tick3 = await runHarnessSync(config());
    expect(tick3.stagedIntents).toBe(1);
    expect(postedAcks).toEqual([expect.objectContaining({ status: "staged", intentId: "intent-mode-1" })]);
    expect(readHarnessModeIntentTrace()).toEqual([]);
  });

  it("escalates to terminal failed ACK after 5 retry attempts and preserves durable trace across clean rounds", async () => {
    const baseHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    const mode = signedModeIntent(baseHead);
    git(["checkout", "--orphan", "temp-diverged"]);
    git(["commit", "-qm", "diverged"]);

    const postedAcks: Array<{ status: string; failureCode?: string; failureDetail?: string }> = [];
    let serveEmpty = false;
    fetchMock.mockImplementation(async (url: unknown, init?: { method?: string; body?: string }) => {
      const path = String(url);
      if (path.includes("/api/harness/report")) {
        return { ok: true, json: async () => ({ harnessProjectId: "project-1" }) };
      }
      if (path.includes("/api/harness/mode-intents/relay")) {
        if (init?.method === "POST") {
          postedAcks.push(JSON.parse(init.body ?? "{}"));
          return { ok: true, status: 200 };
        }
        return { ok: true, text: async () => JSON.stringify({ intents: serveEmpty ? [] : [mode] }) };
      }
      if (path.includes("/api/harness/steering/relay")) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ projects: [] }) };
      }
      return { ok: true, json: async () => ({ decisions: [] }) };
    });

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const res = await applyHarnessModeIntents(config());
      expect(res.issues[0]).toMatchObject({ code: "head_mismatch", retryable: true });
      expect(postedAcks).toEqual([]);
    }

    const finalTick = await applyHarnessModeIntents(config());
    expect(finalTick.issues[0]).toMatchObject({ code: "head_mismatch", retryable: false });
    expect(postedAcks).toEqual([
      expect.objectContaining({
        projectId: "project-1",
        intentId: "intent-mode-1",
        status: "failed",
        failureCode: "head_mismatch",
        failureDetail: "retry grace exhausted after 5 attempts"
      })
    ]);

    serveEmpty = true;
    const cleanSync = await runHarnessSync(config());
    expect(cleanSync.snapshot.issues).toEqual([]);
    expect(parseHarnessSyncSnapshot(stateMocks.state.harness)).toEqual(cleanSync.snapshot);
    expect(readHarnessModeIntentTrace()).toEqual([
      expect.objectContaining({
        intentId: "intent-mode-1",
        code: "head_mismatch",
        attempts: 5,
        terminal: true
      })
    ]);
  });

  it("escalates to terminal failed ACK when 15-minute wall-clock grace expires even on second attempt", async () => {
    vi.useFakeTimers();
    try {
      const t0 = new Date("2026-08-10T10:00:00.000Z");
      vi.setSystemTime(t0);
      const baseHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
      const mode = signedModeIntent(baseHead);
      git(["checkout", "--orphan", "temp-diverged"]);
      git(["commit", "-qm", "diverged"]);

      const postedAcks: Array<{ status: string; failureCode?: string; failureDetail?: string }> = [];
      fetchMock.mockImplementation(async (url: unknown, init?: { method?: string; body?: string }) => {
        if (String(url).includes("/api/harness/mode-intents/relay")) {
          if (init?.method === "POST") {
            postedAcks.push(JSON.parse(init.body ?? "{}"));
            return { ok: true, status: 200 };
          }
          return { ok: true, text: async () => JSON.stringify({ intents: [mode] }) };
        }
        return { ok: true, json: async () => ({}) };
      });

      const first = await applyHarnessModeIntents(config());
      expect(first.issues[0]).toMatchObject({ code: "head_mismatch", retryable: true });
      expect(postedAcks).toEqual([]);

      vi.setSystemTime(new Date(t0.getTime() + 15 * 60 * 1000));
      const second = await applyHarnessModeIntents(config());
      expect(second.issues[0]).toMatchObject({ code: "head_mismatch", retryable: false });
      expect(postedAcks).toEqual([
        expect.objectContaining({
          status: "failed",
          failureCode: "head_mismatch",
          failureDetail: "retry grace exhausted after 2 attempts"
        })
      ]);
      expect(readHarnessModeIntentTrace()[0]).toMatchObject({ attempts: 2, terminal: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains exhausted retry count when terminal failed ACK fails over network and retries immediately next tick", async () => {
    vi.useFakeTimers();
    try {
      const t0 = new Date("2026-08-10T10:00:00.000Z");
      vi.setSystemTime(t0);
      const baseHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
      const mode = signedModeIntent(baseHead);
      git(["checkout", "--orphan", "temp-diverged"]);
      git(["commit", "-qm", "diverged"]);

      let ackAttempts = 0;
      fetchMock.mockImplementation(async (url: unknown, init?: { method?: string }) => {
        if (String(url).includes("/api/harness/mode-intents/relay")) {
          if (init?.method === "POST") {
            ackAttempts += 1;
            return ackAttempts === 1 ? { ok: false, status: 503 } : { ok: true, status: 200 };
          }
          return { ok: true, text: async () => JSON.stringify({ intents: [mode] }) };
        }
        return { ok: true, json: async () => ({}) };
      });

      await applyHarnessModeIntents(config());
      vi.setSystemTime(new Date(t0.getTime() + 16 * 60 * 1000));
      const failedPost = await applyHarnessModeIntents(config());
      expect(ackAttempts).toBe(1);
      expect(failedPost.issues.some((issue) => issue.code === "http_503" && issue.retryable)).toBe(true);

      const retriedPost = await applyHarnessModeIntents(config());
      expect(ackAttempts).toBe(2);
      expect(retriedPost.issues[0]).toMatchObject({ code: "head_mismatch", retryable: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("persists immediate non-retryable failure trace without leaking signatures or local paths", async () => {
    const mode = signedModeIntent();
    mode.intent.issued_by = "attacker@example.test";
    const postedAcks: Array<{ status: string; failureCode?: string }> = [];
    fetchMock.mockImplementation(async (url: unknown, init?: { method?: string; body?: string }) => {
      if (String(url).includes("/api/harness/mode-intents/relay")) {
        if (init?.method === "POST") {
          postedAcks.push(JSON.parse(init.body ?? "{}"));
          return { ok: true, status: 200 };
        }
        return { ok: true, text: async () => JSON.stringify({ intents: [mode] }) };
      }
      return { ok: true, json: async () => ({}) };
    });

    const res = await applyHarnessModeIntents(config());
    expect(res.issues[0]).toMatchObject({ code: "invalid_signature", retryable: false });
    expect(postedAcks).toEqual([expect.objectContaining({ status: "failed", failureCode: "invalid_signature" })]);

    const trace = readHarnessModeIntentTrace();
    expect(trace).toEqual([
      expect.objectContaining({
        intentId: "intent-mode-1",
        projectId: "project-1",
        project: "myproject",
        code: "invalid_signature",
        attempts: 1,
        terminal: true
      })
    ]);
    const serialized = JSON.stringify(trace);
    expect(serialized).not.toContain(root);
    expect(serialized).not.toContain(mode.intent.sig);
    expect(serialized).not.toContain("device-token");
  });
});
