/**
 * Independent adversarial falsification probe for audit finding S1-R1-03.
 *
 * Tests:
 * 1. Real CLI pipeline (dedupeBySourceEventId -> syncEvents/newestFirst) prevents
 *    intra-batch duplicate (source, sourceEventId) from reaching ingestUsageEvents.
 * 2. Direct API/ingestUsageEvents with duplicate (source, sourceEventId) in one batch
 *    still exhibits the first-wins (createMany) vs last-wins (Map) inversion.
 * 3. Cross-batch out-of-order upload (fv>=2) overwrites final/fallback rows with stale
 *    partial snapshots because COMPARABLE_FIELDS uses strict !== without monotonicity.
 *
 * Gated:
 *   BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   npx vitest run tests/evaluator/backend-review/falsify-s1-r1-03.probe.test.ts
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { dedupeBySourceEventId } from "@/cli/collect";
import { syncEvents } from "@/cli/sync";
import { prisma } from "@/server/db";
import { ingestUsageEvents } from "@/server/ingest";
import { generateToken, hashToken, tokenPrefix } from "@/server/tokens";
import type { UsageEventInput } from "@/shared/usage";
import { POST as postUsageBatch } from "../../../app/api/usage/events/batch/route";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;
const RUN_ID = randomUUID().slice(0, 8);
const USER_ID = `review-falsify-s1-r1-03-${RUN_ID}`;
const DEVICE_ID = `review-falsify-s1-r1-03-dev-${RUN_ID}`;
const RAW_TOKEN = generateToken("dtok");

const cliMocks = vi.hoisted(() => ({
  agentFetch: vi.fn(),
  readCredentials: vi.fn(),
  readDevice: vi.fn()
}));

vi.mock("@/cli/fetch", () => ({ agentFetch: cliMocks.agentFetch }));
vi.mock("@/cli/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/cli/config")>();
  return {
    ...actual,
    readCredentials: cliMocks.readCredentials,
    readDevice: cliMocks.readDevice
  };
});

describe.skipIf(!DB_URL)("Falsification probes for S1-R1-03", () => {
  let tokenId = "";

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

  it("refutes CLI intra-batch premise: dedupeBySourceEventId strips intra-batch duplicates before syncEvents/newestFirst", async () => {
    const sharedId = `cli-dedupe-${RUN_ID}`;
    const queuedPartial: UsageEventInput = {
      source: "claude-code",
      sourceEventId: sharedId,
      model: "claude-fable-5",
      fallbackFromModel: null,
      occurredAt: "2026-12-01T00:59:59.000Z",
      inputTokens: 100,
      outputTokens: 5,
      totalTokens: 105
    };
    const collectedFinal: UsageEventInput = {
      source: "claude-code",
      sourceEventId: sharedId,
      model: "claude-opus-4-8",
      fallbackFromModel: "claude-fable-5",
      occurredAt: "2026-12-01T01:00:00.000Z",
      inputTokens: 100,
      outputTokens: 500,
      totalTokens: 600
    };

    // Real agent.ts / index.ts pipeline: dedupeBySourceEventId([...queued, ...collected])
    const events = dedupeBySourceEventId([queuedPartial, collectedFinal]);
    expect(events).toHaveLength(1);
    expect(events[0].outputTokens).toBe(500);

    cliMocks.readCredentials.mockReturnValue({ deviceToken: RAW_TOKEN });
    cliMocks.readDevice.mockReturnValue({ id: DEVICE_ID, name: "Falsify Device" });
    cliMocks.agentFetch.mockImplementation(async (_url: string, init: RequestInit) => {
      const req = new Request("http://localhost/api/usage/events/batch", {
        method: "POST",
        headers: init.headers,
        body: init.body
      }) as never;
      return postUsageBatch(req);
    });

    const syncResult = await syncEvents(
      {
        serverUrl: "http://localhost",
        projectRoots: [],
        sources: { claude: true, codex: false, opencode: false, aider: false, kimicode: false, antigravity: false, grokBuild: false, cursor: false }
      },
      events
    );

    expect(syncResult.received).toBe(1);
    expect(syncResult.inserted).toBe(1);
    expect(syncResult.updated).toBe(0);

    const row = await prisma.usageEvent.findUnique({
      where: { deviceId_source_sourceEventId: { deviceId: DEVICE_ID, source: "claude-code", sourceEventId: sharedId } }
    });
    expect(row?.outputTokens).toBe(500);
    expect(row?.model).toBe("claude-opus-4-8");
    expect(row?.fallbackFromModel).toBe("claude-fable-5");
  });

  it("confirms direct API/ingest intra-batch inversion and cross-batch fallback regression", async () => {
    const deviceV9 = {
      id: DEVICE_ID,
      name: "Falsify Device",
      diagnostics: { agentFeatureVersion: 9 }
    };

    // 1) Direct POST /api/usage/events/batch with intra-batch duplicates (bypassing CLI dedupe)
    const apiIntraId = `api-intra-${RUN_ID}`;
    const intraReq = new Request("http://localhost/api/usage/events/batch", {
      method: "POST",
      headers: { authorization: `Bearer ${RAW_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({
        device: deviceV9,
        events: [
          {
            source: "claude-code",
            sourceEventId: apiIntraId,
            model: "claude-opus-4-8",
            fallbackFromModel: "claude-fable-5",
            occurredAt: "2026-12-01T02:00:00.000Z",
            inputTokens: 100,
            outputTokens: 500,
            totalTokens: 600
          },
          {
            source: "claude-code",
            sourceEventId: apiIntraId,
            model: "claude-fable-5",
            fallbackFromModel: null,
            occurredAt: "2026-12-01T01:59:59.000Z",
            inputTokens: 100,
            outputTokens: 5,
            totalTokens: 105
          }
        ]
      })
    }) as never;
    const intraResp = await postUsageBatch(intraReq);
    expect(intraResp.status).toBe(200);
    const intraRow = await prisma.usageEvent.findUnique({
      where: { deviceId_source_sourceEventId: { deviceId: DEVICE_ID, source: "claude-code", sourceEventId: apiIntraId } }
    });
    expect(intraRow?.outputTokens).toBe(5);
    expect(intraRow?.model).toBe("claude-fable-5");

    // 2) Cross-batch out-of-order fallback regression (mirrors ingest-upsert.test.ts in reverse order)
    const fallbackCrossId = `cross-fallback-${RUN_ID}`;
    await ingestUsageEvents(
      [
        {
          source: "claude-code",
          sourceEventId: fallbackCrossId,
          model: "claude-opus-4-8",
          fallbackFromModel: "claude-fable-5",
          occurredAt: "2026-12-01T03:00:00.000Z",
          inputTokens: 69461,
          outputTokens: 767,
          totalTokens: 70228
        }
      ],
      deviceV9,
      tokenId,
      USER_ID
    );
    await ingestUsageEvents(
      [
        {
          source: "claude-code",
          sourceEventId: fallbackCrossId,
          model: "claude-fable-5",
          fallbackFromModel: null,
          occurredAt: "2026-12-01T03:00:00.000Z",
          inputTokens: 71133,
          outputTokens: 8,
          totalTokens: 71141
        }
      ],
      deviceV9,
      tokenId,
      USER_ID
    );

    const crossRow = await prisma.usageEvent.findUnique({
      where: { deviceId_source_sourceEventId: { deviceId: DEVICE_ID, source: "claude-code", sourceEventId: fallbackCrossId } }
    });
    expect(crossRow?.outputTokens).toBe(8);
    expect(crossRow?.model).toBe("claude-fable-5");
    expect(crossRow?.fallbackFromModel).toBeNull();
  });
});
