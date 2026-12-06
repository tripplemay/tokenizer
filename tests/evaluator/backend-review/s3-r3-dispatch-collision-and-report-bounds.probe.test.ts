import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/server/db";
import { generateToken, hashToken, tokenPrefix } from "@/server/tokens";
import { AGENT_FEATURE_VERSION } from "@/shared/agent-feature-version";
import { CURRENT_AGENT_RELEASE_VERSION } from "@/shared/agent-release-version";
import {
  HARNESS_RELAY_AGENT_FEATURE_VERSION_HEADER,
  HARNESS_RELAY_AGENT_RELEASE_VERSION_HEADER
} from "@/shared/harness-relay-identity";
import { HARNESS_REPORT_MAX_BYTES } from "@/server/harness-mode-intent-api";
import { POST as reportPOST } from "../../../app/api/harness/report/route";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;
const PREFIX = `review-s3-r3-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const USER_ID = `${PREFIX}-user`;
const DEVICE_ID = `${PREFIX}-dev`;
const REPO_KEY_A = `github.com/probe/${PREFIX}-repo-a`;
const REPO_KEY_B = `github.com/probe/${PREFIX}-repo-b`;

let deviceBearer = "";
let projectAId = "";
let projectBId = "";

function agentHeaders(): Record<string, string> {
  return {
    "content-type": "application/json",
    authorization: `Bearer ${deviceBearer}`,
    [HARNESS_RELAY_AGENT_RELEASE_VERSION_HEADER]: CURRENT_AGENT_RELEASE_VERSION,
    [HARNESS_RELAY_AGENT_FEATURE_VERSION_HEADER]: String(AGENT_FEATURE_VERSION)
  };
}

function makeReportRequest(body: unknown) {
  return new Request("http://localhost/api/harness/report", {
    method: "POST",
    headers: agentHeaders(),
    body: JSON.stringify(body)
  }) as never;
}

describe.skipIf(!DB_URL)("S3-R3 Harness control plane probes", () => {
  beforeAll(async () => {
    deviceBearer = generateToken("dtok");
    await prisma.user.create({
      data: {
        id: USER_ID,
        email: `${PREFIX}@example.test`,
        name: "S3 R3 Probe"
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

  it("reproduces S3-R3-01: cross-project dispatch taskId collision drops second project UsageEvent and mutates first project model", async () => {
    const sharedTaskId = "BL-001-evaluator-w1-r0";
    const sha = "a".repeat(40);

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
          headSha: sha,
          features: []
        },
        gate: null,
        dispatchRuns: [
          {
            runId: "run-repo-a-1",
            taskId: sharedTaskId,
            batch: "BL-001",
            feature: null,
            role: "evaluator",
            agentId: "local-cli--codex--evaluator",
            modelFamily: "codex",
            transport: "local-cli",
            lockedSha: sha,
            startedAt: "2026-12-06T10:00:00.000Z",
            finishedAt: "2026-12-06T10:02:00.000Z",
            durationMs: 120000,
            outcome: "RETURNED",
            usageCapture: "materialize",
            usage: {
              model: null,
              input_tokens: 1000,
              cached_input_tokens: 0,
              cache_write_tokens: 0,
              output_tokens: 200,
              reasoning_tokens: 0,
              turns: 2,
              extracted_from: "run-log"
            }
          }
        ]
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
          headSha: sha,
          features: []
        },
        gate: null,
        dispatchRuns: [
          {
            runId: "run-repo-b-1",
            taskId: sharedTaskId,
            batch: "BL-001",
            feature: null,
            role: "evaluator",
            agentId: "local-cli--codex--evaluator",
            modelFamily: "codex",
            transport: "local-cli",
            lockedSha: sha,
            startedAt: "2026-12-06T10:05:00.000Z",
            finishedAt: "2026-12-06T10:08:00.000Z",
            durationMs: 180000,
            outcome: "RETURNED",
            usageCapture: "materialize",
            usage: {
              model: "gpt-5.4",
              input_tokens: 50000,
              cached_input_tokens: 0,
              cache_write_tokens: 0,
              output_tokens: 9000,
              reasoning_tokens: 0,
              turns: 5,
              extracted_from: "run-log"
            }
          }
        ]
      })
    );
    expect(resB.status).toBe(200);

    const dispatchRuns = await prisma.harnessDispatchRun.findMany({
      where: { userId: USER_ID, taskId: sharedTaskId }
    });
    expect(dispatchRuns).toHaveLength(2);

    // Bug: only 1 UsageEvent row exists because sourceEventId = "dispatch:" + taskId collides across projects.
    const eventsForA = await prisma.usageEvent.findMany({
      where: { userId: USER_ID, projectId: projectAId }
    });
    const eventsForB = await prisma.usageEvent.findMany({
      where: { userId: USER_ID, projectId: projectBId }
    });
    expect(eventsForB).toHaveLength(0);
    expect(eventsForA).toHaveLength(1);
    // And Project B's report mutated Project A's UsageEvent.model via unscoped updateMany.
    expect(eventsForA[0]?.model).toBe("gpt-5.4");
    expect(eventsForA[0]?.inputTokens).toBe(1000);
  });

  it("reproduces S3-R3-02: parseLastHalt rejects documented autonomy.last_halt.at field and empty nullable strings with 400", async () => {
    const sha = "b".repeat(40);

    const withAtRes = await reportPOST(
      makeReportRequest({
        repoKey: REPO_KEY_A,
        name: "Repo A",
        agent: {
          releaseVersion: CURRENT_AGENT_RELEASE_VERSION,
          featureVersion: AGENT_FEATURE_VERSION
        },
        state: {
          status: "building",
          batch: "BL-002",
          fixRounds: 0,
          completed: 0,
          total: 1,
          headSha: sha,
          lastHalt: {
            condition: "budget_breach:tokens",
            at: "2026-12-06T10:00:00.000Z",
            detail: "token budget reached"
          },
          features: []
        },
        gate: null,
        dispatchRuns: []
      })
    );
    expect(withAtRes.status).toBe(400);
    const withAtBody = (await withAtRes.json()) as { code: string };
    expect(withAtBody.code).toBe("unknown_field");

    const emptyNullableRes = await reportPOST(
      makeReportRequest({
        repoKey: REPO_KEY_A,
        name: "Repo A",
        agent: {
          releaseVersion: CURRENT_AGENT_RELEASE_VERSION,
          featureVersion: AGENT_FEATURE_VERSION
        },
        state: {
          status: "building",
          batch: "BL-002",
          fixRounds: 0,
          completed: 0,
          total: 1,
          headSha: sha,
          signoff: "",
          features: []
        },
        gate: null,
        dispatchRuns: []
      })
    );
    expect(emptyNullableRes.status).toBe(400);
    const emptyBody = (await emptyNullableRes.json()) as { code: string };
    expect(emptyBody.code).toBe("invalid_string");
  });

  it("reproduces S3-R3-03: assertJsonBounds 5000-node limit rejects valid report payloads under 256KB and within schema array caps", async () => {
    const sha = "c".repeat(40);
    const features = Array.from({ length: 500 }, (_, i) => ({
      id: `F${String(i + 1).padStart(3, "0")}`,
      title: `Feature ${i + 1}`,
      status: "completed",
      executor: "generator"
    }));
    const dispatchRuns = Array.from({ length: 50 }, (_, i) => ({
      runId: `run-${i}`,
      taskId: `task-${i}`,
      batch: "BL-003",
      feature: "F001",
      role: "evaluator",
      agentId: "local-cli--codex--evaluator",
      modelFamily: "codex",
      transport: "local-cli",
      lockedSha: sha,
      startedAt: "2026-12-06T10:00:00.000Z",
      finishedAt: "2026-12-06T10:01:00.000Z",
      durationMs: 60000,
      outcome: "RETURNED",
      usageCapture: "materialize",
      usage: {
        model: "gpt-5.4",
        input_tokens: 100,
        cached_input_tokens: 0,
        cache_write_tokens: 0,
        output_tokens: 50,
        reasoning_tokens: 0,
        turns: 1,
        extracted_from: "run-log"
      }
    }));
    const toolCatalog = Array.from({ length: 150 }, (_, i) => ({
      tool: `tool-${i}`,
      label: `Tool ${i}`,
      invocation: "local-cli",
      role: "evaluator",
      agentCount: 1,
      modelFamilies: ["codex"],
      capabilities: ["review"]
    }));

    const payload = {
      repoKey: REPO_KEY_A,
      name: "Repo A",
      agent: {
        releaseVersion: CURRENT_AGENT_RELEASE_VERSION,
        featureVersion: AGENT_FEATURE_VERSION
      },
      state: {
        status: "verifying",
        batch: "BL-003",
        fixRounds: 0,
        completed: 500,
        total: 500,
        headSha: sha,
        features,
        modes: {
          framework: null,
          execution: "fast",
          autonomy: {
            enabled: false,
            policyValid: null,
            authorizedBy: null,
            expiresAt: null,
            status: null
          },
          dispatch: {
            enabled: true,
            assignments: {},
            agents: [],
            integrations: [],
            toolCatalog,
            familyExclusive: null,
            issues: []
          },
          gate: { pubInstalled: true, guardMode: "signature", pendingGateId: null },
          machinery: { denyListMerged: true, hooks: [], missing: [] }
        }
      },
      gate: null,
      dispatchRuns
    };

    const bytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
    expect(bytes).toBeLessThan(HARNESS_REPORT_MAX_BYTES);

    const res = await reportPOST(makeReportRequest(payload));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("payload_too_complex");
  });
});
