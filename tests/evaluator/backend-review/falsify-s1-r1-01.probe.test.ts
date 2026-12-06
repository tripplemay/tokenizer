/**
 * Adversarial falsification probe for audit finding S1-R1-01.
 * Tests all 8 sub-claims through the HTTP route boundary POST /api/usage/events/batch
 * (JSON-serialized payloads, matching real wire behavior) against real Postgres.
 *
 * Gated:
 *   BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   npx vitest run tests/evaluator/backend-review/falsify-s1-r1-01.probe.test.ts
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/server/db";
import { generateToken, hashToken, tokenPrefix } from "@/server/tokens";
import { POST as postUsageBatch } from "../../../app/api/usage/events/batch/route";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;
const RUN_ID = randomUUID().slice(0, 8);
const USER_ID = `review-falsify-s1r101-${RUN_ID}`;
const DEVICE_ID = `review-falsify-dev-${RUN_ID}`;
const RAW_TOKEN = generateToken("dtok");
const UNPRICED_SIBLING = `review-falsify-unpriced-${RUN_ID}`;
const POISON_MODEL = `review-falsify-poison-${RUN_ID}\u0000bad`;

function makeReq(payload: unknown) {
  return new Request("http://localhost/api/usage/events/batch", {
    method: "POST",
    headers: {
      authorization: `Bearer ${RAW_TOKEN}`,
      "content-type": "application/json"
    },
    body: JSON.stringify(payload)
  }) as never;
}

describe.skipIf(!DB_URL)("Falsification probe for S1-R1-01 via POST /api/usage/events/batch", () => {
  beforeAll(async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }
    await prisma.user.create({
      data: { id: USER_ID, email: `${USER_ID}@example.test`, timezone: "UTC" }
    });
    await prisma.device.create({
      data: { id: DEVICE_ID, userId: USER_ID, name: "Falsify Device" }
    });
    await prisma.deviceToken.create({
      data: {
        userId: USER_ID,
        deviceId: DEVICE_ID,
        tokenHash: hashToken(RAW_TOKEN),
        prefix: tokenPrefix(RAW_TOKEN)
      }
    });
  });

  afterAll(async () => {
    await prisma.modelPrice.deleteMany({ where: { modelKey: UNPRICED_SIBLING } });
    await prisma.user.deleteMany({ where: { id: USER_ID } });
    await prisma.$disconnect();
  });

  it("(1) invalid occurredAt over HTTP JSON aborts entire batch (0 valid rows inserted)", async () => {
    const validId = `f1-valid-${RUN_ID}`;
    await expect(
      postUsageBatch(
        makeReq({
          device: { id: DEVICE_ID, name: "Falsify Device" },
          events: [
            {
              source: "claude-code",
              sourceEventId: validId,
              occurredAt: "2026-12-01T00:00:00.000Z",
              inputTokens: 10,
              outputTokens: 5
            },
            {
              source: "claude-code",
              sourceEventId: `f1-bad-${RUN_ID}`,
              occurredAt: "",
              inputTokens: 10,
              outputTokens: 5
            }
          ]
        })
      )
    ).rejects.toThrow();

    expect(
      await prisma.usageEvent.count({ where: { userId: USER_ID, sourceEventId: validId } })
    ).toBe(0);
  });

  it("(2) costUsd=1e10 and string 'NaN' over HTTP JSON abort batch; note JSON.stringify(NaN) becomes null", async () => {
    // JS NaN serializes to null over JSON, so NaN number cannot cross HTTP wire
    const nanNumResp = await postUsageBatch(
      makeReq({
        device: { id: DEVICE_ID, name: "Falsify Device" },
        events: [
          {
            source: "opencode",
            sourceEventId: `f2-nan-json-${RUN_ID}`,
            occurredAt: "2026-12-01T00:00:00.000Z",
            inputTokens: 1,
            outputTokens: 1,
            costUsd: Number.NaN
          }
        ]
      })
    );
    expect(nanNumResp.status).toBe(200);

    // However, costUsd=1e10 and costUsd="NaN" are valid JSON and abort the batch
    const validId = `f2-valid-${RUN_ID}`;
    await expect(
      postUsageBatch(
        makeReq({
          device: { id: DEVICE_ID, name: "Falsify Device" },
          events: [
            {
              source: "opencode",
              sourceEventId: validId,
              occurredAt: "2026-12-01T00:00:00.000Z",
              inputTokens: 1,
              outputTokens: 1,
              costUsd: 0.01
            },
            {
              source: "opencode",
              sourceEventId: `f2-overflow-${RUN_ID}`,
              occurredAt: "2026-12-01T00:00:00.000Z",
              inputTokens: 1,
              outputTokens: 1,
              costUsd: 1e10
            }
          ]
        })
      )
    ).rejects.toThrow();

    await expect(
      postUsageBatch(
        makeReq({
          device: { id: DEVICE_ID, name: "Falsify Device" },
          events: [
            {
              source: "opencode",
              sourceEventId: `f2-nan-str-${RUN_ID}`,
              occurredAt: "2026-12-01T00:00:00.000Z",
              inputTokens: 1,
              outputTokens: 1,
              costUsd: "NaN"
            }
          ]
        })
      )
    ).rejects.toThrow();

    expect(
      await prisma.usageEvent.count({ where: { userId: USER_ID, sourceEventId: validId } })
    ).toBe(0);
  });

  it("(3) normalizeTokenCount and computeTotalTokens > INT4 max abort entire batch over HTTP JSON", async () => {
    const validId = `f3-valid-${RUN_ID}`;
    await expect(
      postUsageBatch(
        makeReq({
          device: { id: DEVICE_ID, name: "Falsify Device" },
          events: [
            {
              source: "aider",
              sourceEventId: validId,
              occurredAt: "2026-12-01T00:00:00.000Z",
              inputTokens: 1,
              outputTokens: 1
            },
            {
              source: "aider",
              sourceEventId: `f3-big-${RUN_ID}`,
              occurredAt: "2026-12-01T00:00:00.000Z",
              inputTokens: 3_000_000_000,
              outputTokens: 1
            }
          ]
        })
      )
    ).rejects.toThrow();

    expect(
      await prisma.usageEvent.count({ where: { userId: USER_ID, sourceEventId: validId } })
    ).toBe(0);
  });

  it("(4) rawJson object key containing NUL byte aborts entire batch over HTTP JSON", async () => {
    const validId = `f4-valid-${RUN_ID}`;
    await expect(
      postUsageBatch(
        makeReq({
          device: { id: DEVICE_ID, name: "Falsify Device" },
          events: [
            {
              source: "codex",
              sourceEventId: validId,
              occurredAt: "2026-12-01T00:00:00.000Z",
              inputTokens: 1,
              outputTokens: 1
            },
            {
              source: "codex",
              sourceEventId: `f4-bad-${RUN_ID}`,
              occurredAt: "2026-12-01T00:00:00.000Z",
              inputTokens: 1,
              outputTokens: 1,
              rawJson: { ["bad\u0000key"]: "ok" }
            }
          ]
        })
      )
    ).rejects.toThrow();

    expect(
      await prisma.usageEvent.count({ where: { userId: USER_ID, sourceEventId: validId } })
    ).toBe(0);
  });

  it("(5) non-string sourceEventId or model throws TypeError in stripNullBytesFromString over HTTP JSON", async () => {
    await expect(
      postUsageBatch(
        makeReq({
          device: { id: DEVICE_ID, name: "Falsify Device" },
          events: [
            {
              source: "claude-code",
              sourceEventId: 12345,
              occurredAt: "2026-12-01T00:00:00.000Z",
              inputTokens: 1,
              outputTokens: 1
            }
          ]
        })
      )
    ).rejects.toThrow(TypeError);

    await expect(
      postUsageBatch(
        makeReq({
          device: { id: DEVICE_ID, name: "Falsify Device" },
          events: [
            {
              source: "claude-code",
              sourceEventId: `f5-model-${RUN_ID}`,
              model: 999,
              occurredAt: "2026-12-01T00:00:00.000Z",
              inputTokens: 1,
              outputTokens: 1
            }
          ]
        })
      )
    ).rejects.toThrow(TypeError);
  });

  it("(6) NUL byte in device.hostname, platform, or metadata crashes ensureDevice over HTTP JSON", async () => {
    await expect(
      postUsageBatch(
        makeReq({
          device: { id: DEVICE_ID, name: "Falsify Device", hostname: "h\u00001" },
          events: []
        })
      )
    ).rejects.toThrow();

    await expect(
      postUsageBatch(
        makeReq({
          device: { id: DEVICE_ID, name: "Falsify Device", platform: "darwin\u0000x" },
          events: []
        })
      )
    ).rejects.toThrow();

    await expect(
      postUsageBatch(
        makeReq({
          device: { id: DEVICE_ID, name: "Falsify Device", metadata: { ["k\u00001"]: "v\u00001" } },
          events: []
        })
      )
    ).rejects.toThrow();
  });

  it("(7) & (8) NUL in repoKey drops projectId to null, and NUL in model suppresses detectAndTrackUnpricedModels over HTTP JSON", async () => {
    const evtId = `f78-proj-${RUN_ID}`;
    const resp = await postUsageBatch(
      makeReq({
        device: { id: DEVICE_ID, name: "Falsify Device" },
        events: [
          {
            source: "claude-code",
            sourceEventId: evtId,
            repoKey: `github.com/t/r\u0000-${RUN_ID}`,
            model: POISON_MODEL,
            occurredAt: "2026-12-01T00:00:00.000Z",
            inputTokens: 1,
            outputTokens: 1
          },
          {
            source: "claude-code",
            sourceEventId: `f78-ok-${RUN_ID}`,
            model: UNPRICED_SIBLING,
            occurredAt: "2026-12-01T00:00:00.000Z",
            inputTokens: 1,
            outputTokens: 1
          }
        ]
      })
    );
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { newModelKeys?: string[] };
    expect(body.newModelKeys).toEqual([]);

    const row = await prisma.usageEvent.findUnique({
      where: {
        deviceId_source_sourceEventId: {
          deviceId: DEVICE_ID,
          source: "claude-code",
          sourceEventId: evtId
        }
      }
    });
    expect(row?.projectId).toBeNull();
    expect(await prisma.modelPrice.findUnique({ where: { modelKey: UNPRICED_SIBLING } })).toBeNull();
  });
});
