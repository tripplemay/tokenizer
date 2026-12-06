/**
 * Real-Postgres probe for BL-BACKEND-REVIEW Slice S1 Round 2.
 *
 * Gated:
 *   BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   npx vitest run tests/evaluator/backend-review/s1-r2-ingest-edge-cases.probe.test.ts
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/server/db";
import { ingestUsageEvents } from "@/server/ingest";
import { generateToken, hashToken, tokenPrefix } from "@/server/tokens";
import { POST as postUsageBatch } from "../../../app/api/usage/events/batch/route";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;
const RUN_ID = randomUUID().slice(0, 8);
const USER_ID = `review-s1-r2-${RUN_ID}`;
const DEVICE_ID = `review-s1-r2-dev-${RUN_ID}`;
const RAW_TOKEN = generateToken("dtok");

describe.skipIf(!DB_URL)("S1-R2 write-path edge-case probes against real Postgres", () => {
  let tokenId = "";

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }

    await prisma.user.create({
      data: {
        id: USER_ID,
        email: `${USER_ID}@example.test`,
        timezone: "UTC"
      }
    });
    await prisma.device.create({
      data: {
        id: DEVICE_ID,
        userId: USER_ID,
        name: "S1-R2 Probe Device",
        agentReleaseVersion: "1.5.0",
        agentFeatureVersion: 9
      }
    });
    const tok = await prisma.deviceToken.create({
      data: {
        userId: USER_ID,
        deviceId: DEVICE_ID,
        tokenHash: hashToken(RAW_TOKEN),
        prefix: tokenPrefix(RAW_TOKEN)
      }
    });
    tokenId = tok.id;
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER_ID } });
    await prisma.$disconnect();
  });

  it("reproduces S1-R2-01: ensureProject adoption catch overwrites existing repoKey when workspacePath is reused for a new repository", async () => {
    const sharedWorkspace = `/tmp/reused-workspace-${RUN_ID}`;
    const oldRepoKey = `github.com/org/old-repo-${RUN_ID}`;
    const newRepoKey = `github.com/org/new-repo-${RUN_ID}`;
    const oldEventId = `old-repo-evt-${RUN_ID}`;
    const newEventId = `new-repo-evt-${RUN_ID}`;

    // 1. Ingest event for old-repo at sharedWorkspace
    await ingestUsageEvents(
      [
        {
          source: "claude-code",
          sourceEventId: oldEventId,
          repoKey: oldRepoKey,
          gitRemote: `https://${oldRepoKey}.git`,
          workspacePath: sharedWorkspace,
          occurredAt: "2026-12-01T00:00:00.000Z",
          inputTokens: 100,
          outputTokens: 50
        }
      ],
      { id: DEVICE_ID, name: "S1-R2 Probe Device" },
      tokenId,
      USER_ID
    );

    const oldProject = await prisma.project.findUnique({
      where: { userId_repoKey: { userId: USER_ID, repoKey: oldRepoKey } }
    });
    expect(oldProject).not.toBeNull();
    const projectId = oldProject!.id;

    // 2. Directory is re-initialized / remote changed to new-repo at the same workspacePath
    await ingestUsageEvents(
      [
        {
          source: "claude-code",
          sourceEventId: newEventId,
          repoKey: newRepoKey,
          gitRemote: `https://${newRepoKey}.git`,
          workspacePath: sharedWorkspace,
          occurredAt: "2026-12-01T01:00:00.000Z",
          inputTokens: 200,
          outputTokens: 75
        }
      ],
      { id: DEVICE_ID, name: "S1-R2 Probe Device" },
      tokenId,
      USER_ID
    );

    // The original Project row had its repoKey & name overwritten in place
    const goneOldProject = await prisma.project.findUnique({
      where: { userId_repoKey: { userId: USER_ID, repoKey: oldRepoKey } }
    });
    expect(goneOldProject).toBeNull();

    const hijackedProject = await prisma.project.findUnique({ where: { id: projectId } });
    expect(hijackedProject?.repoKey).toBe(newRepoKey);
    expect(hijackedProject?.name).toBe(`new-repo-${RUN_ID}`);

    // Historical UsageEvent for old-repo now links to a Project whose repoKey is new-repo
    const oldEventRow = await prisma.usageEvent.findUnique({
      where: {
        deviceId_source_sourceEventId: {
          deviceId: DEVICE_ID,
          source: "claude-code",
          sourceEventId: oldEventId
        }
      },
      include: { project: true }
    });
    expect(oldEventRow?.repoKey).toBe(oldRepoKey);
    expect(oldEventRow?.projectId).toBe(projectId);
    expect(oldEventRow?.project?.repoKey).toBe(newRepoKey);
  });

  it("reproduces S1-R2-02: failed batch advances Device.lastSyncAt and DeviceToken.lastUsedAt, and stale daemon overwrites Device metadata", async () => {
    const sentinelSyncAt = new Date("2026-11-01T00:00:00.000Z");
    const sentinelUsedAt = new Date("2026-11-01T00:00:00.000Z");
    await prisma.device.update({
      where: { id: DEVICE_ID },
      data: {
        name: "Current Healthy Daemon",
        hostname: "new-host",
        platform: "darwin",
        lastSyncAt: sentinelSyncAt,
        agentReleaseVersion: "1.5.0",
        agentFeatureVersion: 9
      }
    });
    await prisma.deviceToken.update({
      where: { id: tokenId },
      data: { lastUsedAt: sentinelUsedAt }
    });

    // Send a batch that fails in toRow() (invalid occurredAt) from an unversioned/stale daemon
    const failedReq = new Request("http://localhost/api/usage/events/batch", {
      method: "POST",
      headers: {
        authorization: `Bearer ${RAW_TOKEN}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        device: {
          id: DEVICE_ID,
          name: "Orphaned Legacy Daemon",
          hostname: "stale-host",
          platform: "linux",
          diagnostics: { agentFeatureVersion: 1 }
        },
        events: [
          {
            source: "claude-code",
            sourceEventId: `fail-sync-${RUN_ID}`,
            occurredAt: "not-a-date",
            inputTokens: 10,
            outputTokens: 5
          }
        ]
      })
    }) as never;

    await expect(postUsageBatch(failedReq)).rejects.toThrow();

    // 0 events were ingested, yet lastSyncAt, lastUsedAt, and Device metadata were mutated
    const eventCount = await prisma.usageEvent.count({
      where: { userId: USER_ID, sourceEventId: `fail-sync-${RUN_ID}` }
    });
    expect(eventCount).toBe(0);

    const updatedDevice = await prisma.device.findUnique({ where: { id: DEVICE_ID } });
    expect(updatedDevice?.lastSyncAt?.getTime()).toBeGreaterThan(sentinelSyncAt.getTime());
    expect(updatedDevice?.name).toBe("Orphaned Legacy Daemon");
    expect(updatedDevice?.hostname).toBe("stale-host");
    expect(updatedDevice?.platform).toBe("linux");

    const updatedToken = await prisma.deviceToken.findUnique({ where: { id: tokenId } });
    expect(updatedToken?.lastUsedAt?.getTime()).toBeGreaterThan(sentinelUsedAt.getTime());
  });
});
