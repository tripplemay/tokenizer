/**
 * Adversarial falsification probe for finding S1-R1-04.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/server/db";
import { ingestUsageEvents } from "@/server/ingest";
import { generateToken, hashToken, tokenPrefix } from "@/server/tokens";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;
const RUN_ID = randomUUID().slice(0, 8);
const USER_ID = `review-falsify-04-${RUN_ID}`;
const DEV_A = `review-falsify-04-devA-${RUN_ID}`;
const DEV_B = `review-falsify-04-devB-${RUN_ID}`;
const TOK_A = generateToken("dtok");
const TOK_B = generateToken("dtok");

describe.skipIf(!DB_URL)("Falsification S1-R1-04", () => {
  let tokAId = "";
  let tokBId = "";

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }
    await prisma.user.create({
      data: { id: USER_ID, email: `${USER_ID}@example.test`, timezone: "UTC" }
    });
    await prisma.device.createMany({
      data: [
        { id: DEV_A, userId: USER_ID, name: "Dev A" },
        { id: DEV_B, userId: USER_ID, name: "Dev B" }
      ]
    });
    tokAId = (
      await prisma.deviceToken.create({
        data: { userId: USER_ID, deviceId: DEV_A, tokenHash: hashToken(TOK_A), prefix: tokenPrefix(TOK_A) }
      })
    ).id;
    tokBId = (
      await prisma.deviceToken.create({
        data: { userId: USER_ID, deviceId: DEV_B, tokenHash: hashToken(TOK_B), prefix: tokenPrefix(TOK_B) }
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: USER_ID } });
    await prisma.$disconnect();
  });

  it("checks (1): duplicate name-only Project rows fragment getProjectSummary", async () => {
    let dupName = "";
    for (let i = 0; i < 8; i++) {
      const candidate = `NameOnly-${RUN_ID}-${i}`;
      await Promise.all([
        ingestUsageEvents(
          [
            {
              source: "claude-code",
              sourceEventId: `n1-${i}-${RUN_ID}`,
              projectName: candidate,
              workspacePath: null,
              repoKey: null,
              occurredAt: new Date().toISOString(),
              inputTokens: 100,
              outputTokens: 50
            }
          ],
          { id: DEV_A, name: "Dev A" },
          tokAId,
          USER_ID
        ),
        ingestUsageEvents(
          [
            {
              source: "claude-code",
              sourceEventId: `n2-${i}-${RUN_ID}`,
              projectName: candidate,
              workspacePath: null,
              repoKey: null,
              occurredAt: new Date().toISOString(),
              inputTokens: 200,
              outputTokens: 75
            }
          ],
          { id: DEV_B, name: "Dev B" },
          tokBId,
          USER_ID
        )
      ]);
      const found = await prisma.project.findMany({ where: { userId: USER_ID, name: candidate } });
      if (found.length >= 2) {
        dupName = candidate;
        break;
      }
    }
    expect(dupName).not.toBe("");
    const projects = await prisma.project.findMany({ where: { userId: USER_ID, name: dupName } });
    const grouped = await prisma.usageEvent.groupBy({
      by: ["projectId"],
      where: { userId: USER_ID, projectId: { in: projects.map((p) => p.id) } },
      _sum: { totalTokens: true },
      _count: true
    });
    expect(grouped.length).toBeGreaterThanOrEqual(2);
  });

  it("checks (3): concurrent repoKey adoption hits unhandled P2002 on userId_repoKey and drops projectId to null", async () => {
    let sawNullProject = false;
    for (let i = 0; i < 15; i++) {
      const pathA = `/tmp/adopt-a-${RUN_ID}-${i}`;
      const pathB = `/tmp/adopt-b-${RUN_ID}-${i}`;
      const repoKey = `github.com/org/adopt-${RUN_ID}-${i}`;

      // Seed existing repoKey-less project for pathA (synced before git remote existed)
      await ingestUsageEvents(
        [
          {
            source: "claude-code",
            sourceEventId: `pre-${i}-${RUN_ID}`,
            workspacePath: pathA,
            repoKey: null,
            occurredAt: "2026-12-01T00:00:00.000Z",
            inputTokens: 10,
            outputTokens: 10
          }
        ],
        { id: DEV_A, name: "Dev A" },
        tokAId,
        USER_ID
      );

      // Concurrently: Device A adopts repoKey for pathA, while Device B syncs pathB with same repoKey
      const evtA = `adopt-a-${i}-${RUN_ID}`;
      const evtB = `adopt-b-${i}-${RUN_ID}`;
      await Promise.all([
        ingestUsageEvents(
          [
            {
              source: "claude-code",
              sourceEventId: evtA,
              workspacePath: pathA,
              repoKey,
              occurredAt: "2026-12-01T00:01:00.000Z",
              inputTokens: 10,
              outputTokens: 10
            }
          ],
          { id: DEV_A, name: "Dev A" },
          tokAId,
          USER_ID
        ),
        ingestUsageEvents(
          [
            {
              source: "claude-code",
              sourceEventId: evtB,
              workspacePath: pathB,
              repoKey,
              occurredAt: "2026-12-01T00:01:00.000Z",
              inputTokens: 10,
              outputTokens: 10
            }
          ],
          { id: DEV_B, name: "Dev B" },
          tokBId,
          USER_ID
        )
      ]);

      const rows = await prisma.usageEvent.findMany({
        where: { userId: USER_ID, sourceEventId: { in: [evtA, evtB] } },
        select: { sourceEventId: true, projectId: true }
      });
      if (rows.some((r) => r.projectId === null)) {
        sawNullProject = true;
        break;
      }
    }
    expect(sawNullProject).toBe(true);
  });
});
