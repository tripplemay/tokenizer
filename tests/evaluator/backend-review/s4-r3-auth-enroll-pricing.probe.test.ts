import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  scheduledAfter: [] as Array<() => Promise<void> | void>,
  authSession: { user: { id: "review-s4-r3-admin", role: "admin", email: "admin@review.local" } } as unknown,
  revalidateTag: vi.fn()
}));

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return {
    ...actual,
    after: (fn: () => Promise<void> | void) => {
      state.scheduledAfter.push(fn);
    }
  };
});

vi.mock("next/cache", () => ({
  revalidateTag: state.revalidateTag,
  unstable_cache: <T extends (...args: never[]) => unknown>(fn: T) => fn
}));

vi.mock("@/auth", () => ({
  auth: async () => state.authSession
}));

import { prisma } from "@/server/db";
import { normalizePrice } from "@/server/pricing/review";
import { POST as reviewPost } from "../../../app/api/admin/pricing/review/route";

const RUN_TAG = `review-s4-r3-${randomUUID().slice(0, 8)}`;

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("S4-R3 pricing review edge-case probes", () => {
  const createdModels: string[] = [];

  beforeEach(() => {
    state.scheduledAfter = [];
    state.revalidateTag.mockClear();
    state.authSession = { user: { id: "review-s4-r3-admin", role: "admin", email: "admin@review.local" } };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    if (createdModels.length > 0) {
      await prisma.modelPrice.deleteMany({ where: { modelKey: { in: createdModels } } });
    }
    await prisma.$disconnect();
  });

  it("reproduces S4-R3-01: normalizePrice and review edit silently coerce invalid/negative/NaN cache tiers to base input", async () => {
    // 1) Pure unit check: negative / NaN cache tiers silently fall back to `input` instead of returning null
    expect(normalizePrice({ input: 3, cacheRead: -5, cacheWrite: Number.NaN, output: 15 })).toEqual({
      input: 3,
      cacheRead: 3,
      cacheWrite: 3,
      output: 15
    });

    // 2) End-to-end via POST /api/admin/pricing/review:
    //    Simulates both direct invalid API input (-1) and UI typo Number("0,3") -> NaN -> JSON null
    const modelKey = `${RUN_TAG}-cache-coerce`;
    createdModels.push(modelKey);
    await prisma.modelPrice.create({ data: { modelKey, status: "detected" } });

    const uiTypoCacheRead = Number("0,3"); // NaN, serialized to JSON `null` by JSON.stringify
    const req = new NextRequest("http://localhost/api/admin/pricing/review", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        modelKey,
        action: "edit",
        price: { input: 3, cacheRead: uiTypoCacheRead, cacheWrite: -1, output: 15 }
      })
    });
    const res = await reviewPost(req);
    expect(res.status).toBe(200);

    const updated = await prisma.modelPrice.findUnique({ where: { modelKey } });
    expect(updated?.status).toBe("approved");
    expect(Number(updated?.cacheRead)).toBe(3);
    expect(Number(updated?.cacheWrite)).toBe(3);
  });

  it("reproduces S4-R3-02: concurrent approve vs relookup on /api/admin/pricing/review produces an approved row with null prices", async () => {
    const modelKey = `${RUN_TAG}-approve-relookup-race`;
    createdModels.push(modelKey);
    await prisma.modelPrice.create({
      data: {
        modelKey,
        status: "pending_review",
        input: 5,
        cacheRead: 0.5,
        cacheWrite: 6.25,
        output: 25,
        pricedAt: new Date("2026-12-01T00:00:00.000Z")
      }
    });

    // Simulate concurrent relookup committing between approve's findUnique check and blind update({ where: { modelKey } })
    const origFindUnique = prisma.modelPrice.findUnique;
    let interleaved = false;
    (prisma.modelPrice as unknown as { findUnique: typeof origFindUnique }).findUnique = (async (
      args: Parameters<typeof origFindUnique>[0]
    ) => {
      const row = await origFindUnique.call(prisma.modelPrice, args);
      if (!interleaved && (args as { where?: { modelKey?: string } })?.where?.modelKey === modelKey) {
        interleaved = true;
        const relookupReq = new NextRequest("http://localhost/api/admin/pricing/review", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ modelKey, action: "relookup" })
        });
        const relookupRes = await reviewPost(relookupReq);
        expect(relookupRes.status).toBe(200);
      }
      return row;
    }) as unknown as typeof origFindUnique;

    let res: Response;
    try {
      const approveReq = new NextRequest("http://localhost/api/admin/pricing/review", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modelKey, action: "approve" })
      });
      res = await reviewPost(approveReq);
    } finally {
      (prisma.modelPrice as unknown as { findUnique: typeof origFindUnique }).findUnique = origFindUnique;
    }

    expect(res.status).toBe(200);

    const row = await prisma.modelPrice.findUnique({ where: { modelKey } });
    // Row is marked "approved" (removed from actionable queue) while all four price columns are null!
    expect(row?.status).toBe("approved");
    expect(row?.input).toBeNull();
    expect(row?.output).toBeNull();
    expect(row?.cacheRead).toBeNull();
    expect(row?.cacheWrite).toBeNull();
  });
});
