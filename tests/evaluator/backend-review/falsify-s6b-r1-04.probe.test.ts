/**
 * Adversarial verification probe for S6b-R1-04 (parseAiderUsage).
 *
 * Tests all three claimed failure modes end-to-end:
 * 1) Full-history re-emission on append + server-side duplicate scan overhead
 * 2) sourceEventId collision on truncation corrupting historical UsageEvent rows
 *    via correctStaleDuplicates (overwriting model/tokens while preserving stale
 *    occurredAt and costUsd)
 * 3) Unconditional recordFile() poisoning the cursor when readFileSync fails
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { emptyCursor } from "@/cli/cursor";
import { parseAiderUsage } from "@/parsers/aider";
import { prisma } from "@/server/db";
import { ingestUsageEvents } from "@/server/ingest";
import { AGENT_FEATURE_VERSION } from "@/shared/agent-feature-version";
import { generateToken, hashToken, tokenPrefix } from "@/server/tokens";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;
const RUN_ID = randomUUID().slice(0, 8);
const USER_ID = `review-falsify-s6b-r1-04-${RUN_ID}`;
const DEVICE_ID = `review-falsify-s6b-r1-04-dev-${RUN_ID}`;
const RAW_TOKEN = generateToken("dtok");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(!DB_URL)("Falsify S6b-R1-04: parseAiderUsage end-to-end verification", () => {
  let tokenId = "";

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }
    await prisma.user.create({
      data: { id: USER_ID, email: `${USER_ID}@example.test`, timezone: "UTC" }
    });
    await prisma.device.create({
      data: { id: DEVICE_ID, userId: USER_ID, name: "Falsify Aider Probe Device" }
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

  it("reproduces S6b-R1-04 end-to-end: truncation collides sourceEventId and corrupts historical DB row via correctStaleDuplicates", async () => {
    const root = makeTempDir("falsify-s6b-r1-04-db-");
    const projectDir = join(root, "proj");
    mkdirSync(projectDir, { recursive: true });
    const historyFile = join(projectDir, ".aider.chat.history.md");

    // Initial session on May 17 using qwen3-coder-plus (already in ModelPrice)
    writeFileSync(
      historyFile,
      [
        "# aider chat started at 2026-05-17T10:00:00.000Z",
        "# Using model: qwen3-coder-plus",
        "Tokens: 100 sent, 20 received. Cost: $0.01 message, $0.01 session."
      ].join("\n") + "\n"
    );

    const cursor = emptyCursor();
    const tick1 = parseAiderUsage({ homeDir: root, projectRoots: [root], cursor });
    expect(tick1.events).toHaveLength(1);
    const oldSourceEventId = tick1.events[0].sourceEventId;
    expect(oldSourceEventId).toBe(`aider:${historyFile}:3`);

    const deviceInput = {
      id: DEVICE_ID,
      name: "Falsify Aider Probe Device",
      diagnostics: { agentFeatureVersion: AGENT_FEATURE_VERSION }
    };

    const ingest1 = await ingestUsageEvents(tick1.events, deviceInput, tokenId, USER_ID);
    expect(ingest1.inserted).toBe(1);

    // Append 1 new turn -> parser re-emits BOTH turns (old + new)
    appendFileSync(historyFile, "Tokens: 300 sent, 50 received. Cost: $0.03 message, $0.04 session.\n");
    const tick2 = parseAiderUsage({ homeDir: root, projectRoots: [root], cursor });
    expect(tick2.events).toHaveLength(2);
    expect(tick2.events[0].sourceEventId).toBe(oldSourceEventId);

    const ingest2 = await ingestUsageEvents(tick2.events, deviceInput, tokenId, USER_ID);
    expect(ingest2.inserted).toBe(1);
    expect(ingest2.duplicates).toBe(1);

    // Truncate / restart history on May 18 using kimi-k3-preview (also in ModelPrice)
    writeFileSync(
      historyFile,
      [
        "# aider chat started at 2026-05-18T12:00:00.000Z",
        "# Using model: kimi-k3-preview",
        "Tokens: 9,999 sent, 888 received. Cost: $0.50 message, $0.50 session."
      ].join("\n") + "\n"
    );

    const tick3 = parseAiderUsage({ homeDir: root, projectRoots: [root], cursor });
    expect(tick3.events).toHaveLength(1);
    expect(tick3.events[0].sourceEventId).toBe(oldSourceEventId);

    // Server collides on (deviceId, source, sourceEventId) and overwrites historical row
    const ingest3 = await ingestUsageEvents(tick3.events, deviceInput, tokenId, USER_ID);
    expect(ingest3.inserted).toBe(0);
    expect(ingest3.updated).toBe(1);

    const rows = await prisma.usageEvent.findMany({
      where: { userId: USER_ID, deviceId: DEVICE_ID, source: "aider" },
      orderBy: { sourceEventId: "asc" }
    });
    // Still only 2 rows instead of 3: May 17 turn 1 was overwritten in place
    expect(rows).toHaveLength(2);
    const corrupted = rows.find((r) => r.sourceEventId === oldSourceEventId)!;
    expect(corrupted.model).toBe("kimi-k3-preview");
    expect(corrupted.totalTokens).toBe(9999 + 888);
    // occurredAt and costUsd stay pinned to the May 17 event!
    expect(corrupted.occurredAt.toISOString()).toBe("2026-05-17T10:00:00.000Z");
    expect(Number(corrupted.costUsd)).toBeCloseTo(0.01, 6);
  });

  it("reproduces S6b-R1-04 read-error bug: recordFile advances cursor despite readFileSync failure, permanently skipping file once readable", () => {
    const root = makeTempDir("falsify-s6b-r1-04-perm-");
    const projectDir = join(root, "proj");
    mkdirSync(projectDir, { recursive: true });
    const historyFile = join(projectDir, ".aider.chat.history.md");

    writeFileSync(
      historyFile,
      [
        "# aider chat started at 2026-05-17T10:00:00.000Z",
        "# Using model: qwen3-coder-plus",
        "Tokens: 500 sent, 100 received."
      ].join("\n") + "\n"
    );

    // Make file unreadable while keeping parent dir searchable so statSync succeeds
    chmodSync(historyFile, 0o000);
    try {
      const cursor = emptyCursor();
      const failedTick = parseAiderUsage({ homeDir: root, projectRoots: [root], cursor });
      expect(failedTick.events).toHaveLength(0);
      expect(failedTick.warnings.some((w) => w.includes("Failed to read Aider history"))).toBe(true);

      // Bug: cursor recorded the unreadable file's (mtimeMs, size) anyway
      expect(Object.keys(cursor.files)).toHaveLength(1);

      // Restore read permissions (chmod updates ctime, not mtimeMs or size)
      chmodSync(historyFile, 0o644);
      const recoveredTick = parseAiderUsage({ homeDir: root, projectRoots: [root], cursor });
      // File is permanently skipped despite never having been read!
      expect(recoveredTick.events).toHaveLength(0);
    } finally {
      chmodSync(historyFile, 0o644);
    }
  });
});
