/**
 * Adversarial falsification probe for S2-R1-06:
 * Verifies both sides:
 * 1. Normal ingestUsageEvents for unattributed events (no repoKey/workspacePath/projectName)
 *    creates/links a Project row named "Unknown Project" and IS counted by getSummary.
 * 2. Edge-case paths (ensureProject failure fallback, pre-project dispatch materialization,
 *    or Project deletion SetNull) leave projectId = null, which getSummary omits while
 *    getProjectSummary / getDeviceDetail / getModelDetail classify as "Unknown Project".
 *
 * Gated:
 *   BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   npx vitest run tests/evaluator/backend-review/falsify-s2-r1-06.probe.test.ts
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({
  unstable_cache: <T extends (...args: never[]) => unknown>(fn: T) => fn,
  revalidateTag: vi.fn(),
}));

import { prisma } from "@/server/db";
import { ingestUsageEvents } from "@/server/ingest";
import { getDeviceDetail, getModelDetail, getProjectSummary, getSummary } from "@/server/summaries";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;
const RUN_ID = randomUUID().slice(0, 8);
const USER_ID = `review-falsify-s2-r1-06-${RUN_ID}`;
const DEV_ID = `review-falsify-s2-r1-06-dev-${RUN_ID}`;
const TOKEN_ID = `review-falsify-s2-r1-06-tok-${RUN_ID}`;

describe.skipIf(!DB_URL)("Falsification S2-R1-06: normal unattributed ingest vs projectId=null edge cases", () => {
  beforeAll(async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }

    await prisma.user.create({
      data: { id: USER_ID, email: `${USER_ID}@example.test`, timezone: "UTC" },
    });
    await prisma.device.create({
      data: { id: DEV_ID, userId: USER_ID, name: "Falsify Dev" },
    });
    await prisma.deviceToken.create({
      data: {
        id: TOKEN_ID,
        userId: USER_ID,
        deviceId: DEV_ID,
        tokenHash: `hash-${RUN_ID}`,
        prefix: "tok_test",
      },
    });
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER_ID } });
    await prisma.$disconnect();
  });

  it("normal unattributed ingest links a Project('Unknown Project') row and IS counted by getSummary", async () => {
    const occurredAt = new Date().toISOString();
    const res = await ingestUsageEvents(
      [
        {
          source: "claude-code",
          sourceEventId: `normal-unattr-${RUN_ID}`,
          model: "claude-sonnet-4-6",
          inputTokens: 400,
          outputTokens: 100,
          totalTokens: 500,
          occurredAt,
        },
      ],
      { id: DEV_ID, name: "Falsify Dev" },
      TOKEN_ID,
      USER_ID
    );
    expect(res.inserted).toBe(1);

    const row = await prisma.usageEvent.findFirst({
      where: { userId: USER_ID, sourceEventId: `normal-unattr-${RUN_ID}` },
      include: { project: true },
    });
    expect(row?.projectId).not.toBeNull();
    expect(row?.project?.name).toBe("Unknown Project");

    const summary = await getSummary(USER_ID, "all");
    expect(summary.unknownProjectTokens).toBe(500);
    expect(summary.unknownProjectBillable).toBe(500);
  });

  it("edge-case projectId=null row is classified as 'Unknown Project' in detail/project views but omitted from getSummary", async () => {
    const now = new Date();
    await prisma.usageEvent.create({
      data: {
        userId: USER_ID,
        deviceId: DEV_ID,
        projectId: null,
        source: "claude-code",
        sourceEventId: `null-proj-${RUN_ID}`,
        model: "claude-sonnet-4-6",
        inputTokens: 800,
        outputTokens: 200,
        totalTokens: 1000,
        occurredAt: now,
      },
    });

    const [summary, projects, deviceDetail, modelDetail] = await Promise.all([
      getSummary(USER_ID, "all"),
      getProjectSummary(USER_ID, "all"),
      getDeviceDetail(USER_ID, DEV_ID, "all"),
      getModelDetail(USER_ID, "claude-sonnet-4-6", now.getTime() - 60_000, now.getTime() + 60_000),
    ]);

    // All three sibling views show the projectId=null group as "Unknown Project" (1000 tokens)
    const nullProjectRanking = projects.find((p) => p.projectId === null);
    expect(nullProjectRanking?.name).toBe("Unknown Project");
    expect(nullProjectRanking?.totalTokens).toBe(1000);

    if (!deviceDetail.device) throw new Error("Expected deviceDetail.device");
    const nullDevicePrj = deviceDetail.byProject.find((p) => p.projectId === null);
    expect(nullDevicePrj?.name).toBe("Unknown Project");
    expect(nullDevicePrj?.totalTokens).toBe(1000);

    const nullModelPrj = modelDetail.byProject.find((p) => p.projectId === null);
    expect(nullModelPrj?.name).toBe("Unknown Project");
    expect(nullModelPrj?.totalTokens).toBe(1000);

    // getSummary still reports only the 500-token Project(name='Unknown Project') row, omitting the 1000-token projectId=null row
    expect(summary.totalTokens).toBe(1500);
    expect(summary.unknownProjectTokens).toBe(500);
    expect(summary.unknownProjectBillable).toBe(500);
  });
});
