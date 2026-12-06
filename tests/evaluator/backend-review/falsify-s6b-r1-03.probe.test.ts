/**
 * Independent adversarial falsification probe for audit finding S6b-R1-03.
 *
 * Verifies end-to-end (parseCodexUsage -> dedupeBySourceEventId -> ingestUsageEvents
 * against PostgreSQL with AGENT_FEATURE_VERSION >= PARSER_CORRECTION_FEATURE_VERSION):
 * 1. Verbatim cross-file replay of a snapshot whose last_token_usage was cumulative
 *    causes incremental cursor run to emit the inflated lastUsage and correctStaleDuplicates
 *    to overwrite the previously-correct delta in PostgreSQL.
 * 2. Even when last_token_usage matches the true delta, a secondary rollout file lacking
 *    model metadata overwrites the stored UsageEvent.model to null via correctStaleDuplicates.
 * 3. A resumed rollout file with a new turn carrying cumulative/stale last_token_usage
 *    inflates the newly inserted turn because highWater from the skipped file was lost.
 *
 * Gated:
 *   BACKEND_REVIEW_DB_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *   npx vitest run tests/evaluator/backend-review/falsify-s6b-r1-03.probe.test.ts
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { dedupeBySourceEventId } from "@/cli/collect";
import { emptyCursor } from "@/cli/cursor";
import { parseCodexUsage } from "@/parsers/codex";
import { prisma } from "@/server/db";
import { ingestUsageEvents } from "@/server/ingest";
import { AGENT_FEATURE_VERSION } from "@/shared/agent-feature-version";
import { generateToken, hashToken, tokenPrefix } from "@/server/tokens";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;
const RUN_ID = randomUUID().slice(0, 8);
const USER_ID = `review-falsify-s6b-r1-03-${RUN_ID}`;
const DEVICE_ID = `review-falsify-s6b-r1-03-dev-${RUN_ID}`;
const RAW_TOKEN = generateToken("dtok");
const SEEDED_MODEL = "gpt-5.6-codex-preview";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "falsify-s6b-r1-03-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(!DB_URL)("Falsification probes for S6b-R1-03", () => {
  let tokenId = "";

  const deviceInput = {
    id: DEVICE_ID,
    name: "Falsify Codex Device",
    diagnostics: {
      agentVersion: "1.0.0",
      agentFeatureVersion: AGENT_FEATURE_VERSION,
      queueDepth: 0
    }
  };

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }
    await prisma.user.create({
      data: { id: USER_ID, email: `${USER_ID}@example.test`, timezone: "UTC" }
    });
    await prisma.device.create({
      data: { id: DEVICE_ID, userId: USER_ID, name: "Falsify Codex Device" }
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

  it("reproduces S6b-R1-03 end-to-end: skipped rollout file drops highWater and correctStaleDuplicates overwrites Turn 2 in Postgres", async () => {
    const homeDir = makeTempHome();
    const sessionsDir = join(homeDir, ".codex", "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const sessionId = `sess-falsify-e2e-${RUN_ID}`;

    const sessionMeta = {
      type: "session_meta",
      timestamp: "2026-12-01T00:00:00.000Z",
      payload: { id: sessionId, cwd: `/tmp/proj-${RUN_ID}`, model: SEEDED_MODEL }
    };
    const turn1 = {
      type: "event_msg",
      timestamp: "2026-12-01T00:00:02.000Z",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 80, cached_input_tokens: 0, output_tokens: 20, total_tokens: 100 },
          last_token_usage: { input_tokens: 80, cached_input_tokens: 0, output_tokens: 20, total_tokens: 100 }
        }
      }
    };
    // Turn 2 carries cumulative-style last_token_usage=150; in a-rollout.jsonl, highWater=100 clamps it to delta=50.
    const turn2 = {
      type: "event_msg",
      timestamp: "2026-12-01T00:00:03.000Z",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 120, cached_input_tokens: 0, output_tokens: 30, total_tokens: 150 },
          last_token_usage: { input_tokens: 120, cached_input_tokens: 0, output_tokens: 30, total_tokens: 150 }
        }
      }
    };

    writeFileSync(
      join(sessionsDir, "a-rollout.jsonl"),
      [sessionMeta, turn1, turn2].map((r) => JSON.stringify(r)).join("\n") + "\n"
    );

    const cursor = emptyCursor();
    const tick1 = parseCodexUsage({ homeDir, projectRoots: [], cursor });
    expect(tick1.events.map((e) => e.totalTokens)).toEqual([100, 50]);
    const turn2Id = tick1.events[1].sourceEventId;

    const res1 = await ingestUsageEvents(dedupeBySourceEventId(tick1.events), deviceInput, tokenId, USER_ID);
    expect(res1.inserted).toBe(2);

    const beforeRow = await prisma.usageEvent.findUnique({
      where: { deviceId_source_sourceEventId: { deviceId: DEVICE_ID, source: "codex", sourceEventId: turn2Id } }
    });
    expect(beforeRow?.totalTokens).toBe(50);

    // Secondary/resumed rollout file copies Turn 2 verbatim.
    writeFileSync(
      join(sessionsDir, "b-rollout.jsonl"),
      [sessionMeta, turn2].map((r) => JSON.stringify(r)).join("\n") + "\n"
    );

    // Cold scan sees a-rollout first and emits 0 new events from b-rollout.
    const cold = parseCodexUsage({ homeDir, projectRoots: [] });
    expect(cold.events.map((e) => e.totalTokens)).toEqual([100, 50]);

    // Incremental tick skips a-rollout.jsonl -> empty highWater -> emits Turn 2 with totalTokens=150.
    const tick2 = parseCodexUsage({ homeDir, projectRoots: [], cursor });
    expect(tick2.events).toHaveLength(1);
    expect(tick2.events[0].sourceEventId).toBe(turn2Id);
    expect(tick2.events[0].totalTokens).toBe(150);

    const res2 = await ingestUsageEvents(dedupeBySourceEventId(tick2.events), deviceInput, tokenId, USER_ID);
    expect(res2.inserted).toBe(0);
    expect(res2.updated).toBe(1);

    const afterRow = await prisma.usageEvent.findUnique({
      where: { deviceId_source_sourceEventId: { deviceId: DEVICE_ID, source: "codex", sourceEventId: turn2Id } }
    });
    expect(afterRow?.totalTokens).toBe(150);
    expect(afterRow?.inputTokens).toBe(120);
    expect(afterRow?.outputTokens).toBe(30);
  });

  it("reproduces S6b-R1-03 variant: even with accurate last_token_usage, replay file without model overwrites stored model to null", async () => {
    const homeDir = makeTempHome();
    const sessionsDir = join(homeDir, ".codex", "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const sessionId = `sess-falsify-model-${RUN_ID}`;

    const sessionMetaWithModel = {
      type: "session_meta",
      timestamp: "2026-12-01T00:00:00.000Z",
      payload: { id: sessionId, cwd: `/tmp/proj-${RUN_ID}`, model: SEEDED_MODEL }
    };
    const sessionMetaNoModel = {
      type: "session_meta",
      timestamp: "2026-12-01T00:00:00.000Z",
      payload: { id: sessionId, cwd: `/tmp/proj-${RUN_ID}` }
    };
    const turn1 = {
      type: "event_msg",
      timestamp: "2026-12-01T00:00:02.000Z",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 80, cached_input_tokens: 0, output_tokens: 20, total_tokens: 100 },
          last_token_usage: { input_tokens: 80, cached_input_tokens: 0, output_tokens: 20, total_tokens: 100 }
        }
      }
    };
    const turn2 = {
      type: "event_msg",
      timestamp: "2026-12-01T00:00:03.000Z",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 120, cached_input_tokens: 0, output_tokens: 30, total_tokens: 150 },
          last_token_usage: { input_tokens: 40, cached_input_tokens: 0, output_tokens: 10, total_tokens: 50 }
        }
      }
    };

    writeFileSync(
      join(sessionsDir, "a-rollout.jsonl"),
      [sessionMetaWithModel, turn1, turn2].map((r) => JSON.stringify(r)).join("\n") + "\n"
    );

    const cursor = emptyCursor();
    const tick1 = parseCodexUsage({ homeDir, projectRoots: [], cursor });
    const turn2Id = tick1.events[1].sourceEventId;
    await ingestUsageEvents(dedupeBySourceEventId(tick1.events), deviceInput, tokenId, USER_ID);

    const beforeRow = await prisma.usageEvent.findUnique({
      where: { deviceId_source_sourceEventId: { deviceId: DEVICE_ID, source: "codex", sourceEventId: turn2Id } }
    });
    expect(beforeRow?.model).toBe(SEEDED_MODEL);

    writeFileSync(
      join(sessionsDir, "b-rollout.jsonl"),
      [sessionMetaNoModel, turn2].map((r) => JSON.stringify(r)).join("\n") + "\n"
    );

    const tick2 = parseCodexUsage({ homeDir, projectRoots: [], cursor });
    expect(tick2.events).toHaveLength(1);
    const res2 = await ingestUsageEvents(dedupeBySourceEventId(tick2.events), deviceInput, tokenId, USER_ID);
    expect(res2.updated).toBe(1);

    const afterRow = await prisma.usageEvent.findUnique({
      where: { deviceId_source_sourceEventId: { deviceId: DEVICE_ID, source: "codex", sourceEventId: turn2Id } }
    });
    expect(afterRow?.model).toBeNull();
  });

  it("reproduces S6b-R1-03 resumed-turn inflation: new turn in b-rollout falls back to stale last_token_usage when a-rollout is skipped", async () => {
    const homeDir = makeTempHome();
    const sessionsDir = join(homeDir, ".codex", "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const sessionId = `sess-falsify-resume-${RUN_ID}`;

    const sessionMeta = {
      type: "session_meta",
      timestamp: "2026-12-01T00:00:00.000Z",
      payload: { id: sessionId, cwd: `/tmp/proj-${RUN_ID}`, model: SEEDED_MODEL }
    };
    const turn1 = {
      type: "event_msg",
      timestamp: "2026-12-01T00:00:02.000Z",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 120, cached_input_tokens: 0, output_tokens: 30, total_tokens: 150 },
          last_token_usage: { input_tokens: 120, cached_input_tokens: 0, output_tokens: 30, total_tokens: 150 }
        }
      }
    };

    writeFileSync(
      join(sessionsDir, "a-rollout.jsonl"),
      [sessionMeta, turn1].map((r) => JSON.stringify(r)).join("\n") + "\n"
    );

    const cursor = emptyCursor();
    const tick1 = parseCodexUsage({ homeDir, projectRoots: [], cursor });
    await ingestUsageEvents(dedupeBySourceEventId(tick1.events), deviceInput, tokenId, USER_ID);

    // Resumed file advances total_token_usage by 50 (150 -> 200), but last_token_usage is 200.
    const turn2Resumed = {
      type: "event_msg",
      timestamp: "2026-12-01T00:05:00.000Z",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 160, cached_input_tokens: 0, output_tokens: 40, total_tokens: 200 },
          last_token_usage: { input_tokens: 160, cached_input_tokens: 0, output_tokens: 40, total_tokens: 200 }
        }
      }
    };
    writeFileSync(
      join(sessionsDir, "b-rollout.jsonl"),
      [sessionMeta, turn2Resumed].map((r) => JSON.stringify(r)).join("\n") + "\n"
    );

    const cold = parseCodexUsage({ homeDir, projectRoots: [] });
    expect(cold.events.map((e) => e.totalTokens)).toEqual([150, 50]);

    const tick2 = parseCodexUsage({ homeDir, projectRoots: [], cursor });
    expect(tick2.events).toHaveLength(1);
    expect(tick2.events[0].totalTokens).toBe(200);

    const res2 = await ingestUsageEvents(dedupeBySourceEventId(tick2.events), deviceInput, tokenId, USER_ID);
    expect(res2.inserted).toBe(1);
    const stored = await prisma.usageEvent.findUnique({
      where: {
        deviceId_source_sourceEventId: {
          deviceId: DEVICE_ID,
          source: "codex",
          sourceEventId: tick2.events[0].sourceEventId
        }
      }
    });
    expect(stored?.totalTokens).toBe(200);
  });
});
