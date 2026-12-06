import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({
  revalidateTag: vi.fn(),
  unstable_cache: <T extends (...args: never[]) => unknown>(fn: T) => fn
}));

import { prisma } from "@/server/db";
import { loadEffectivePrices } from "@/server/model-prices";
import { detectAndTrackUnpricedModels, planModelPriceDetection } from "@/server/pricing/detect";
import { decomposeCost, estimateCost, getModelPrice, sumCostAcrossModels } from "@/shared/model-pricing";

const RUN_TAG = `review-s4-r2-${randomUUID().slice(0, 8)}`;

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("S4-R2 pricing prototype-key probes", () => {
  const createdModels: string[] = [];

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

  it("reproduces S4-R2-01: prototype-key model ('constructor' / '__proto__') skips detection, drops __proto__ in loadEffectivePrices, and poisons cost totals to NaN", async () => {
    // 1) planModelPriceDetection & detectAndTrackUnpricedModels check MODEL_PRICES[key] without Object.hasOwn
    expect(planModelPriceDetection(["constructor", "__proto__"], new Set())).toEqual([]);
    const detected = await detectAndTrackUnpricedModels(["constructor", "__proto__"]);
    expect(detected).toEqual([]);

    // 2) estimateCost / getModelPrice / decomposeCost resolve Object.prototype.constructor instead of null
    expect(typeof getModelPrice("constructor")).toBe("function");
    expect(
      estimateCost("constructor", {
        inputTokens: 1000,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 500
      })
    ).toBeNaN();
    expect(
      decomposeCost("constructor", {
        inputTokens: 1000,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 500
      })?.total
    ).toBeNaN();

    // 3) One event with model="constructor" poisons the entire tenant's sumCostAcrossModels result to NaN
    const summary = sumCostAcrossModels([
      {
        model: "claude-opus-4-8",
        inputTokens: 1_000_000,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0
      },
      {
        model: "constructor",
        inputTokens: 100,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 50
      }
    ]);
    expect(summary.cost).toBeNaN();

    // 4) Even if an approved ModelPrice row exists for "__proto__", loadEffectivePrices writes overlay["__proto__"]
    //    on `{}` (mutating the prototype rather than defining an own property), so `{ ...MODEL_PRICES, ...overlay }` drops it.
    const protoKey = "__proto__";
    const existingProto = await prisma.modelPrice.findUnique({ where: { modelKey: protoKey } });
    if (!existingProto) {
      createdModels.push(protoKey);
      await prisma.modelPrice.create({
        data: {
          modelKey: protoKey,
          status: "approved",
          input: 1,
          cacheRead: 1,
          cacheWrite: 1,
          output: 2,
          notes: RUN_TAG
        }
      });
    }

    const effective = await loadEffectivePrices();
    expect(Object.hasOwn(effective, "__proto__")).toBe(false);
    expect(
      estimateCost(
        "__proto__",
        { inputTokens: 1000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 500 },
        effective
      )
    ).toBeNaN();
  });
});
