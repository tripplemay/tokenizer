import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({
  unstable_cache: <T extends (...args: never[]) => unknown>(fn: T) => fn
}));

import { scanHarnessDispatchRuns } from "@/cli/harness-dispatch";
import { prisma } from "@/server/db";
import { getBatchCost, loadCurrentBatchTransitions } from "@/server/harness-cost";
import { generateToken, hashToken, tokenPrefix } from "@/server/tokens";
import { AGENT_FEATURE_VERSION } from "@/shared/agent-feature-version";
import { CURRENT_AGENT_RELEASE_VERSION } from "@/shared/agent-release-version";
import {
  HARNESS_RELAY_AGENT_FEATURE_VERSION_HEADER,
  HARNESS_RELAY_AGENT_RELEASE_VERSION_HEADER
} from "@/shared/harness-relay-identity";
import { POST as reportPOST } from "../../../app/api/harness/report/route";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;
const PREFIX = `review-falsify-s3r301-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const USER_ID = `${PREFIX}-user`;
const DEVICE_ID = `${PREFIX}-dev`;
const REPO_KEY_A = `github.com/probe/${PREFIX}-repo-a`;
const REPO_KEY_B = `github.com/probe/${PREFIX}-repo-b`;

let deviceBearer = "";
let projectAId = "";
let projectBId = "";
let tmpRoot = "";

function makeTempGitRepo(name: string): { path: string; headSha: string } {
  const repoPath = join(tmpRoot, name);
  mkdirSync(repoPath, { recursive: true });
  execFileSync("git", ["init"], { cwd: repoPath, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "probe@example.test"], { cwd: repoPath, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Probe"], { cwd: repoPath, stdio: "ignore" });
  execFileSync("git", ["commit", "--allow-empty", "-m", "init"], { cwd: repoPath, stdio: "ignore" });
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoPath, encoding: "utf8" }).trim();

  writeFileSync(
    join(repoPath, ".agents-registry.json"),
    JSON.stringify({
      schema: "tool-integrations/1",
      integrations: [
        {
          tool: "codex",
          model_family: "codex",
          local_cli: { command: "codex" }
        }
      ]
    })
  );

  mkdirSync(join(repoPath, ".harness-dispatch"), { recursive: true });
  return { path: repoPath, headSha };
}

function makeReportRequest(body: unknown) {
  return new Request("http://localhost/api/harness/report", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${deviceBearer}`,
      [HARNESS_RELAY_AGENT_RELEASE_VERSION_HEADER]: CURRENT_AGENT_RELEASE_VERSION,
      [HARNESS_RELAY_AGENT_FEATURE_VERSION_HEADER]: String(AGENT_FEATURE_VERSION)
    },
    body: JSON.stringify(body)
  }) as never;
}

describe.skipIf(!DB_URL)("Falsify S3-R3-01: cross-project dispatch taskId collision", () => {
  beforeAll(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), `${PREFIX}-`));
    deviceBearer = generateToken("dtok");

    await prisma.user.create({
      data: {
        id: USER_ID,
        email: `${PREFIX}@example.test`,
        name: "Falsify S3-R3-01"
      }
    });
    await prisma.device.create({
      data: {
        id: DEVICE_ID,
        userId: USER_ID,
        name: "probe-mac",
        agentReleaseVersion: CURRENT_AGENT_RELEASE_VERSION,
        agentFeatureVersion: AGENT_FEATURE_VERSION
      }
    });
    await prisma.deviceToken.create({
      data: {
        userId: USER_ID,
        deviceId: DEVICE_ID,
        tokenHash: hashToken(deviceBearer),
        prefix: tokenPrefix(deviceBearer)
      }
    });
    const projA = await prisma.project.create({
      data: { userId: USER_ID, name: `${PREFIX}-a`, repoKey: REPO_KEY_A }
    });
    const projB = await prisma.project.create({
      data: { userId: USER_ID, name: `${PREFIX}-b`, repoKey: REPO_KEY_B }
    });
    projectAId = projA.id;
    projectBId = projB.id;
  });

  afterAll(async () => {
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
    await prisma.usageEvent.deleteMany({ where: { userId: USER_ID } });
    await prisma.harnessDispatchRun.deleteMany({ where: { userId: USER_ID } });
    await prisma.harnessTransition.deleteMany({ where: { userId: USER_ID } });
    await prisma.harnessBatchArchive.deleteMany({ where: { userId: USER_ID } });
    await prisma.harnessGate.deleteMany({ where: { userId: USER_ID } });
    await prisma.harnessModeIntent.deleteMany({ where: { userId: USER_ID } });
    await prisma.harnessProject.deleteMany({ where: { userId: USER_ID } });
    await prisma.project.deleteMany({ where: { userId: USER_ID } });
    await prisma.deviceToken.deleteMany({ where: { userId: USER_ID } });
    await prisma.device.deleteMany({ where: { userId: USER_ID } });
    await prisma.user.deleteMany({ where: { id: USER_ID } });
    await prisma.$disconnect();
  });

  it("confirms S3-R3-01 end-to-end from agent scanHarnessDispatchRuns through getBatchCost", async () => {
    const repoA = makeTempGitRepo("repo-a");
    const repoB = makeTempGitRepo("repo-b");

    // Step 1: both repos enter verifying on batch BL-001 (creates HarnessProject + HarnessTransition at t0)
    const initA = await reportPOST(
      makeReportRequest({
        repoKey: REPO_KEY_A,
        name: "Repo A",
        agent: {
          releaseVersion: CURRENT_AGENT_RELEASE_VERSION,
          featureVersion: AGENT_FEATURE_VERSION
        },
        state: {
          status: "verifying",
          batch: "BL-001",
          fixRounds: 0,
          completed: 1,
          total: 1,
          headSha: repoA.headSha,
          features: []
        },
        gate: null,
        dispatchRuns: []
      })
    );
    expect(initA.status).toBe(200);
    const { harnessProjectId: hpAId } = (await initA.json()) as { harnessProjectId: string };

    const initB = await reportPOST(
      makeReportRequest({
        repoKey: REPO_KEY_B,
        name: "Repo B",
        agent: {
          releaseVersion: CURRENT_AGENT_RELEASE_VERSION,
          featureVersion: AGENT_FEATURE_VERSION
        },
        state: {
          status: "verifying",
          batch: "BL-001",
          fixRounds: 0,
          completed: 1,
          total: 1,
          headSha: repoB.headSha,
          features: []
        },
        gate: null,
        dispatchRuns: []
      })
    );
    expect(initB.status).toBe(200);
    const { harnessProjectId: hpBId } = (await initB.json()) as { harnessProjectId: string };

    // Step 2: both repos produce run-meta-BL-001-evaluator-w1-r0.json without run_id (as sandbox-profile.sh does)
    const sharedTaskId = "BL-001-evaluator-w1-r0";
    const tRunStart = new Date(Date.now() + 50).toISOString();
    const tRunEnd = new Date(Date.now() + 150).toISOString();

    writeFileSync(
      join(repoA.path, ".harness-dispatch", `run-meta-${sharedTaskId}.json`),
      JSON.stringify({
        task_id: sharedTaskId,
        agent_id: "local-cli--codex--evaluator",
        model_family: "codex",
        role: "evaluator",
        batch: "BL-001",
        ref: repoA.headSha,
        started_at: tRunStart,
        finished_at: tRunEnd,
        duration_s: 120,
        outcome: "RETURNED",
        usage_capture: "materialize",
        usage: {
          model: null,
          input_tokens: 1_000,
          cached_input_tokens: 0,
          cache_write_tokens: 0,
          output_tokens: 200,
          reasoning_tokens: 0,
          turns: 2,
          extracted_from: "run-log"
        }
      })
    );

    writeFileSync(
      join(repoB.path, ".harness-dispatch", `run-meta-${sharedTaskId}.json`),
      JSON.stringify({
        task_id: sharedTaskId,
        agent_id: "local-cli--codex--evaluator",
        model_family: "codex",
        role: "evaluator",
        batch: "BL-001",
        ref: repoB.headSha,
        started_at: tRunStart,
        finished_at: tRunEnd,
        duration_s: 180,
        outcome: "RETURNED",
        usage_capture: "materialize",
        usage: {
          model: "gpt-5.4",
          input_tokens: 50_000,
          cached_input_tokens: 0,
          cache_write_tokens: 0,
          output_tokens: 9_000,
          reasoning_tokens: 0,
          turns: 5,
          extracted_from: "run-log"
        }
      })
    );

    const scannedA = scanHarnessDispatchRuns(repoA.path, new Set());
    const scannedB = scanHarnessDispatchRuns(repoB.path, new Set());
    expect(scannedA).toHaveLength(1);
    expect(scannedB).toHaveLength(1);
    expect(scannedA[0].taskId).toBe(sharedTaskId);
    expect(scannedA[0].runId).toBe(sharedTaskId);
    expect(scannedB[0].taskId).toBe(sharedTaskId);
    expect(scannedB[0].runId).toBe(sharedTaskId);

    const resA = await reportPOST(
      makeReportRequest({
        repoKey: REPO_KEY_A,
        name: "Repo A",
        agent: {
          releaseVersion: CURRENT_AGENT_RELEASE_VERSION,
          featureVersion: AGENT_FEATURE_VERSION
        },
        state: {
          status: "verifying",
          batch: "BL-001",
          fixRounds: 0,
          completed: 1,
          total: 1,
          headSha: repoA.headSha,
          features: []
        },
        gate: null,
        dispatchRuns: scannedA
      })
    );
    expect(resA.status).toBe(200);

    const resB = await reportPOST(
      makeReportRequest({
        repoKey: REPO_KEY_B,
        name: "Repo B",
        agent: {
          releaseVersion: CURRENT_AGENT_RELEASE_VERSION,
          featureVersion: AGENT_FEATURE_VERSION
        },
        state: {
          status: "verifying",
          batch: "BL-001",
          fixRounds: 0,
          completed: 1,
          total: 1,
          headSha: repoB.headSha,
          features: []
        },
        gate: null,
        dispatchRuns: scannedB
      })
    );
    expect(resB.status).toBe(200);

    // Both HarnessDispatchRuns exist
    const runRows = await prisma.harnessDispatchRun.findMany({
      where: { userId: USER_ID, taskId: sharedTaskId }
    });
    expect(runRows).toHaveLength(2);

    // Repo B's UsageEvent is completely dropped; Repo A's model was mutated to "gpt-5.4"
    const usageA = await prisma.usageEvent.findMany({ where: { userId: USER_ID, projectId: projectAId } });
    const usageB = await prisma.usageEvent.findMany({ where: { userId: USER_ID, projectId: projectBId } });
    expect(usageA).toHaveLength(1);
    expect(usageA[0]?.model).toBe("gpt-5.4");
    expect(usageA[0]?.inputTokens).toBe(1_000);
    expect(usageB).toHaveLength(0);

    // Consequence on getBatchCost: Repo B reports 0 tokens and $0 despite 59,000 dispatch tokens
    const nowMs = Date.now() + 5_000;
    const transitionsA = await loadCurrentBatchTransitions(hpAId);
    const transitionsB = await loadCurrentBatchTransitions(hpBId);
    const costA = await getBatchCost(USER_ID, { projectId: projectAId, repoKey: REPO_KEY_A }, transitionsA, nowMs);
    const costB = await getBatchCost(USER_ID, { projectId: projectBId, repoKey: REPO_KEY_B }, transitionsB, nowMs);

    expect(costA?.totalComputeTokens).toBe(1_200);
    expect(costB?.totalComputeTokens).toBe(0);
    expect(costB?.totalCostUsd).toBe(0);
  });
});
