/**
 * Real-Postgres probe for BL-BACKEND-REVIEW Slice S1 (Write path: usage + quota batch ingest).
 *
 * Gated:
 *   BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   npx vitest run tests/evaluator/backend-review/s1-r1-write-path.probe.test.ts
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/server/db";
import { ingestUsageEvents } from "@/server/ingest";
import { generateToken, hashToken, tokenPrefix } from "@/server/tokens";
import { POST as postUsageBatch } from "../../../app/api/usage/events/batch/route";
import { POST as postQuotaBatch } from "../../../app/api/quota/snapshots/batch/route";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;
const RUN_ID = randomUUID().slice(0, 8);
const USER_ID = `review-s1-r1-${RUN_ID}`;
const DEVICE_A_ID = `review-s1-r1-devA-${RUN_ID}`;
const DEVICE_B_ID = `review-s1-r1-devB-${RUN_ID}`;
const RAW_TOKEN_A = generateToken("dtok");
const RAW_TOKEN_B = generateToken("dtok");
const MODEL_DETECT_PROBE = `review-s1-r1-unpriced-${RUN_ID}`;
const MODEL_DETECT_POISON = `review-s1-r1-poison-${RUN_ID}\u0000bad`;

describe.skipIf(!DB_URL)("S1-R1 write-path probes against real Postgres", () => {
  let tokenAId = "";
  let tokenBId = "";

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
    await prisma.device.createMany({
      data: [
        { id: DEVICE_A_ID, userId: USER_ID, name: "Probe Device A" },
        { id: DEVICE_B_ID, userId: USER_ID, name: "Probe Device B" }
      ]
    });
    const tokA = await prisma.deviceToken.create({
      data: {
        userId: USER_ID,
        deviceId: DEVICE_A_ID,
        tokenHash: hashToken(RAW_TOKEN_A),
        prefix: tokenPrefix(RAW_TOKEN_A)
      }
    });
    const tokB = await prisma.deviceToken.create({
      data: {
        userId: USER_ID,
        deviceId: DEVICE_B_ID,
        tokenHash: hashToken(RAW_TOKEN_B),
        prefix: tokenPrefix(RAW_TOKEN_B)
      }
    });
    tokenAId = tokA.id;
    tokenBId = tokB.id;
  });

  afterAll(async () => {
    await prisma.modelPrice.deleteMany({
      where: { modelKey: MODEL_DETECT_PROBE }
    });
    await prisma.user.deleteMany({ where: { id: USER_ID } });
    await prisma.$disconnect();
  });

  it("reproduces S1-R1-01a: invalid occurredAt in one event aborts entire batch", async () => {
    const validId = `valid-date-${RUN_ID}`;
    await expect(
      ingestUsageEvents(
        [
          {
            source: "claude-code",
            sourceEventId: validId,
            occurredAt: "2026-12-01T00:00:00.000Z",
            inputTokens: 10,
            outputTokens: 5
          },
          {
            source: "claude-code",
            sourceEventId: `bad-date-${RUN_ID}`,
            occurredAt: "not-a-valid-date",
            inputTokens: 10,
            outputTokens: 5
          }
        ],
        { id: DEVICE_A_ID, name: "Probe Device A" },
        tokenAId,
        USER_ID
      )
    ).rejects.toThrow();

    const persisted = await prisma.usageEvent.count({
      where: { userId: USER_ID, sourceEventId: validId }
    });
    expect(persisted).toBe(0);
  });

  it("reproduces S1-R1-01b: costUsd Decimal(18,8) overflow and NaN abort entire batch", async () => {
    const validId = `valid-cost-${RUN_ID}`;
    await expect(
      ingestUsageEvents(
        [
          {
            source: "opencode",
            sourceEventId: validId,
            occurredAt: "2026-12-01T00:00:00.000Z",
            inputTokens: 10,
            outputTokens: 5,
            costUsd: 0.01
          },
          {
            source: "opencode",
            sourceEventId: `overflow-cost-${RUN_ID}`,
            occurredAt: "2026-12-01T00:00:00.000Z",
            inputTokens: 10,
            outputTokens: 5,
            costUsd: 1e10
          }
        ],
        { id: DEVICE_A_ID, name: "Probe Device A" },
        tokenAId,
        USER_ID
      )
    ).rejects.toThrow();

    await expect(
      ingestUsageEvents(
        [
          {
            source: "opencode",
            sourceEventId: `nan-cost-${RUN_ID}`,
            occurredAt: "2026-12-01T00:00:00.000Z",
            inputTokens: 10,
            outputTokens: 5,
            costUsd: Number.NaN
          }
        ],
        { id: DEVICE_A_ID, name: "Probe Device A" },
        tokenAId,
        USER_ID
      )
    ).rejects.toThrow();

    const persisted = await prisma.usageEvent.count({
      where: { userId: USER_ID, sourceEventId: validId }
    });
    expect(persisted).toBe(0);
  });

  it("reproduces S1-R1-01c: computeTotalTokens INT4 overflow aborts entire batch", async () => {
    const validId = `valid-int4-${RUN_ID}`;
    await expect(
      ingestUsageEvents(
        [
          {
            source: "claude-code",
            sourceEventId: validId,
            occurredAt: "2026-12-01T00:00:00.000Z",
            inputTokens: 10,
            outputTokens: 5
          },
          {
            source: "claude-code",
            sourceEventId: `overflow-int4-${RUN_ID}`,
            occurredAt: "2026-12-01T00:00:00.000Z",
            inputTokens: 1_500_000_000,
            outputTokens: 1_500_000_000
          }
        ],
        { id: DEVICE_A_ID, name: "Probe Device A" },
        tokenAId,
        USER_ID
      )
    ).rejects.toThrow();

    const persisted = await prisma.usageEvent.count({
      where: { userId: USER_ID, sourceEventId: validId }
    });
    expect(persisted).toBe(0);
  });

  it("reproduces S1-R1-01d: NUL byte in rawJson object key and non-string fields abort entire batch", async () => {
    const validId = `valid-nulkey-${RUN_ID}`;
    await expect(
      ingestUsageEvents(
        [
          {
            source: "claude-code",
            sourceEventId: validId,
            occurredAt: "2026-12-01T00:00:00.000Z",
            inputTokens: 10,
            outputTokens: 5
          },
          {
            source: "claude-code",
            sourceEventId: `bad-nulkey-${RUN_ID}`,
            occurredAt: "2026-12-01T00:00:00.000Z",
            inputTokens: 10,
            outputTokens: 5,
            rawJson: { ["bad\u0000key"]: "value" }
          }
        ],
        { id: DEVICE_A_ID, name: "Probe Device A" },
        tokenAId,
        USER_ID
      )
    ).rejects.toThrow();

    await expect(
      ingestUsageEvents(
        [
          {
            source: "claude-code",
            sourceEventId: `nonstring-model-${RUN_ID}`,
            model: 12345 as unknown as string,
            occurredAt: "2026-12-01T00:00:00.000Z",
            inputTokens: 10,
            outputTokens: 5
          }
        ],
        { id: DEVICE_A_ID, name: "Probe Device A" },
        tokenAId,
        USER_ID
      )
    ).rejects.toThrow();

    const persisted = await prisma.usageEvent.count({
      where: { userId: USER_ID, sourceEventId: validId }
    });
    expect(persisted).toBe(0);
  });

  it("reproduces S1-R1-01e: NUL byte in device.hostname crashes ensureDevice; NUL in repoKey drops projectId; NUL in model suppresses detectAndTrackUnpricedModels", async () => {
    await expect(
      ingestUsageEvents(
        [
          {
            source: "claude-code",
            sourceEventId: `dev-nul-${RUN_ID}`,
            occurredAt: "2026-12-01T00:00:00.000Z",
            inputTokens: 1,
            outputTokens: 1
          }
        ],
        { id: DEVICE_A_ID, name: "Probe Device A", hostname: "host\u0000bad" },
        tokenAId,
        USER_ID
      )
    ).rejects.toThrow();

    const evtNulProj = `proj-nul-${RUN_ID}`;
    const res = await ingestUsageEvents(
      [
        {
          source: "claude-code",
          sourceEventId: evtNulProj,
          repoKey: `github.com/test/nul\u0000repo-${RUN_ID}`,
          workspacePath: `/tmp/nul\u0000path-${RUN_ID}`,
          model: MODEL_DETECT_POISON,
          occurredAt: "2026-12-01T00:00:00.000Z",
          inputTokens: 1,
          outputTokens: 1
        },
        {
          source: "claude-code",
          sourceEventId: `proj-ok-${RUN_ID}`,
          model: MODEL_DETECT_PROBE,
          occurredAt: "2026-12-01T00:00:00.000Z",
          inputTokens: 1,
          outputTokens: 1
        }
      ],
      { id: DEVICE_A_ID, name: "Probe Device A" },
      tokenAId,
      USER_ID
    );

    const row = await prisma.usageEvent.findUnique({
      where: {
        deviceId_source_sourceEventId: {
          deviceId: DEVICE_A_ID,
          source: "claude-code",
          sourceEventId: evtNulProj
        }
      }
    });
    expect(row?.projectId).toBeNull();
    expect(res.newModelKeys).toEqual([]);
    const trackedProbe = await prisma.modelPrice.findUnique({ where: { modelKey: MODEL_DETECT_PROBE } });
    expect(trackedProbe).toBeNull();
  });

  it("reproduces S1-R1-02: POST /api/usage/events/batch throws on invalid JSON and lacks event count/payload limits", async () => {
    const badJsonReq = new Request("http://localhost/api/usage/events/batch", {
      method: "POST",
      headers: { authorization: `Bearer ${RAW_TOKEN_A}`, "content-type": "application/json" },
      body: "{not-json"
    }) as never;

    await expect(postUsageBatch(badJsonReq)).rejects.toThrow();

    const hugeEvents = Array.from({ length: 500 }, (_, i) => ({
      source: "claude-code",
      sourceEventId: `bulk-${RUN_ID}-${i}`,
      occurredAt: "2026-12-01T00:00:00.000Z",
      inputTokens: 1,
      outputTokens: 1
    }));
    const largeReq = new Request("http://localhost/api/usage/events/batch", {
      method: "POST",
      headers: { authorization: `Bearer ${RAW_TOKEN_A}`, "content-type": "application/json" },
      body: JSON.stringify({
        device: { id: DEVICE_A_ID, name: "Probe Device A" },
        events: hugeEvents
      })
    }) as never;
    const resp = await postUsageBatch(largeReq);
    expect(resp.status).toBe(200);
    const json = (await resp.json()) as { inserted: number; received: number };
    expect(json.received).toBe(500);
    expect(json.inserted).toBe(500);
  });

  it("reproduces S1-R1-03: correctStaleDuplicates regresses final rows on intra-batch duplicates and out-of-order batches", async () => {
    const deviceV9 = {
      id: DEVICE_A_ID,
      name: "Probe Device A",
      diagnostics: { agentFeatureVersion: 9 }
    };
    const intraId = `intra-dup-${RUN_ID}`;
    await ingestUsageEvents(
      [
        {
          source: "claude-code",
          sourceEventId: intraId,
          model: "claude-opus-4-8",
          fallbackFromModel: "claude-fable-5",
          occurredAt: "2026-12-01T01:00:00.000Z",
          inputTokens: 100,
          outputTokens: 500,
          totalTokens: 600
        },
        {
          source: "claude-code",
          sourceEventId: intraId,
          model: "claude-fable-5",
          fallbackFromModel: null,
          occurredAt: "2026-12-01T00:59:59.000Z",
          inputTokens: 100,
          outputTokens: 5,
          totalTokens: 105
        }
      ],
      deviceV9,
      tokenAId,
      USER_ID
    );

    const afterIntra = await prisma.usageEvent.findUnique({
      where: {
        deviceId_source_sourceEventId: {
          deviceId: DEVICE_A_ID,
          source: "claude-code",
          sourceEventId: intraId
        }
      }
    });
    expect(afterIntra?.outputTokens).toBe(5);
    expect(afterIntra?.model).toBe("claude-fable-5");
    expect(afterIntra?.fallbackFromModel).toBeNull();

    const crossId = `cross-dup-${RUN_ID}`;
    await ingestUsageEvents(
      [
        {
          source: "claude-code",
          sourceEventId: crossId,
          model: "claude-opus-4-8",
          occurredAt: "2026-12-01T02:00:00.000Z",
          inputTokens: 200,
          outputTokens: 800,
          totalTokens: 1000
        }
      ],
      deviceV9,
      tokenAId,
      USER_ID
    );
    await ingestUsageEvents(
      [
        {
          source: "claude-code",
          sourceEventId: crossId,
          model: "claude-opus-4-8",
          occurredAt: "2026-12-01T02:00:00.000Z",
          inputTokens: 200,
          outputTokens: 12,
          totalTokens: 212
        }
      ],
      deviceV9,
      tokenAId,
      USER_ID
    );
    const afterCross = await prisma.usageEvent.findUnique({
      where: {
        deviceId_source_sourceEventId: {
          deviceId: DEVICE_A_ID,
          source: "claude-code",
          sourceEventId: crossId
        }
      }
    });
    expect(afterCross?.outputTokens).toBe(12);
    expect(afterCross?.totalTokens).toBe(212);
  });

  it("reproduces S1-R1-04a: ensureProject creates duplicate name-only rows when devices sync concurrently", async () => {
    let sawDuplicates = false;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const dupProjName = `Concurrent NameOnly ${RUN_ID}-${attempt}`;
      await Promise.all([
        ingestUsageEvents(
          [
            {
              source: "aider",
              sourceEventId: `conc-a-${attempt}-${RUN_ID}`,
              projectName: dupProjName,
              workspacePath: null,
              repoKey: null,
              occurredAt: "2026-12-01T03:00:00.000Z",
              inputTokens: 10,
              outputTokens: 10
            }
          ],
          { id: DEVICE_A_ID, name: "Probe Device A" },
          tokenAId,
          USER_ID
        ),
        ingestUsageEvents(
          [
            {
              source: "aider",
              sourceEventId: `conc-b-${attempt}-${RUN_ID}`,
              projectName: dupProjName,
              workspacePath: null,
              repoKey: null,
              occurredAt: "2026-12-01T03:00:00.000Z",
              inputTokens: 10,
              outputTokens: 10
            }
          ],
          { id: DEVICE_B_ID, name: "Probe Device B" },
          tokenBId,
          USER_ID
        )
      ]);
      const rows = await prisma.project.findMany({
        where: { userId: USER_ID, name: dupProjName, workspacePath: null }
      });
      if (rows.length >= 2) {
        sawDuplicates = true;
        break;
      }
    }
    expect(sawDuplicates).toBe(true);
  });

  it("reproduces S1-R1-04b: workspacePath-only event clobbers canonical Project.name set by repoKey", async () => {
    const folder = `/tmp/local-folder-${RUN_ID}`;
    const repoKey = `github.com/org/canonical-repo-${RUN_ID}`;
    await ingestUsageEvents(
      [
        {
          source: "claude-code",
          sourceEventId: `canon-1-${RUN_ID}`,
          repoKey,
          workspacePath: folder,
          occurredAt: "2026-12-01T04:00:00.000Z",
          inputTokens: 10,
          outputTokens: 10
        }
      ],
      { id: DEVICE_A_ID, name: "Probe Device A" },
      tokenAId,
      USER_ID
    );
    const beforeClobber = await prisma.project.findUnique({
      where: { userId_repoKey: { userId: USER_ID, repoKey } }
    });
    expect(beforeClobber?.name).toBe(`canonical-repo-${RUN_ID}`);

    await ingestUsageEvents(
      [
        {
          source: "aider",
          sourceEventId: `canon-2-${RUN_ID}`,
          repoKey: null,
          workspacePath: folder,
          occurredAt: "2026-12-01T04:01:00.000Z",
          inputTokens: 10,
          outputTokens: 10
        }
      ],
      { id: DEVICE_A_ID, name: "Probe Device A" },
      tokenAId,
      USER_ID
    );
    const afterClobber = await prisma.project.findUnique({
      where: { userId_repoKey: { userId: USER_ID, repoKey } }
    });
    expect(afterClobber?.name).toBe(`local-folder-${RUN_ID}`);
  });

  it("reproduces S1-R1-06: ingestUsageEvents does not re-check DeviceToken.revokedAt before mutating Device and inserting events", async () => {
    const revokableToken = generateToken("dtok");
    const revRow = await prisma.deviceToken.create({
      data: {
        userId: USER_ID,
        deviceId: DEVICE_A_ID,
        tokenHash: hashToken(revokableToken),
        prefix: tokenPrefix(revokableToken)
      }
    });
    const revokedAt = new Date();
    await prisma.deviceToken.update({
      where: { id: revRow.id },
      data: { revokedAt }
    });

    const evtId = `revoked-toctou-${RUN_ID}`;
    const res = await ingestUsageEvents(
      [
        {
          source: "claude-code",
          sourceEventId: evtId,
          occurredAt: "2026-12-01T06:00:00.000Z",
          inputTokens: 1,
          outputTokens: 1
        }
      ],
      { id: DEVICE_A_ID, name: "Stale Name After Revoke" },
      revRow.id,
      USER_ID
    );
    expect(res.inserted).toBe(1);
    const updatedToken = await prisma.deviceToken.findUnique({ where: { id: revRow.id } });
    expect(updatedToken?.revokedAt).not.toBeNull();
    expect(updatedToken?.lastUsedAt).not.toBeNull();
  });

  it("verifies known issue F-38 still present on POST /api/quota/snapshots/batch", async () => {
    const badReq = new Request("http://localhost/api/quota/snapshots/batch", {
      method: "POST",
      headers: { authorization: `Bearer ${RAW_TOKEN_A}`, "content-type": "application/json" },
      body: JSON.stringify({
        snapshots: [
          {
            provider: "codex-chatgpt",
            accountKey: "acct-1",
            windowKey: "rate_limit_primary",
            utilization: 100
          }
        ]
      })
    }) as never;

    await expect(postQuotaBatch(badReq)).rejects.toThrow();
  });
});
