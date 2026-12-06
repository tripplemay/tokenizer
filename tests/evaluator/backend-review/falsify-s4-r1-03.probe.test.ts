import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({
  revalidateTag: vi.fn(),
  unstable_cache: <T extends (...args: never[]) => unknown>(fn: T) => fn
}));

import { prisma } from "@/server/db";
import { loadEffectivePrices } from "@/server/model-prices";
import { lookupPriceViaLLM } from "@/server/pricing/llm-fallback";
import { runPriceLookups } from "@/server/pricing/lookup";
import { classifyStructuredCandidates, parseLiteLLMPrice, parseOpenRouterPrice } from "@/server/pricing/sources";

const RUN_TAG = `review-falsify-s4r103-${randomUUID().slice(0, 8)}`;
const createdModels: string[] = [];

function trackModel(key: string) {
  createdModels.push(key);
  return key;
}

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("Falsification of S4-R1-03", () => {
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

  it("verifies perMillion rejects booleans/null/arrays while accepting empty/whitespace strings", () => {
    // Booleans / null / arrays are rejected by perMillion (returns null), NOT coerced to 0/1
    const withBooleans = parseOpenRouterPrice(
      [
        {
          id: "openai/bool-cache",
          pricing: {
            prompt: "0.000005",
            completion: "0.000025",
            input_cache_read: false as unknown as string,
            input_cache_write: true as unknown as string
          }
        }
      ],
      "openai/bool-cache",
      "https://openrouter.ai/openai/bool-cache"
    );
    expect(withBooleans).not.toBeNull();
    expect(withBooleans?.cacheRead).toBeNull();
    expect(withBooleans?.cacheWrite).toBeNull();

    // Empty/whitespace strings ARE coerced to 0 and cause auto_applied $0 billing rates
    const withEmptyStrings = parseOpenRouterPrice(
      [
        {
          id: "openai/empty-cache",
          pricing: {
            prompt: "0.000005",
            completion: "0.000025",
            input_cache_read: "",
            input_cache_write: "   "
          }
        }
      ],
      "openai/empty-cache",
      "https://openrouter.ai/openai/empty-cache"
    );
    expect(withEmptyStrings?.cacheRead).toBe(0);
    expect(withEmptyStrings?.cacheWrite).toBe(0);

    const classified = classifyStructuredCandidates("gpt-empty-cache", null, withEmptyStrings);
    expect(classified?.status).toBe("auto_applied");
    expect(classified?.price).toEqual({
      input: 5,
      output: 25,
      cacheRead: 0,
      cacheWrite: 0
    });

    // Empty strings in LiteLLM JSON (if present) also coerce to 0
    const liteEmpty = parseLiteLLMPrice(
      {
        "x-empty": {
          input_cost_per_token: "" as unknown as number,
          output_cost_per_token: " " as unknown as number,
          cache_read_input_token_cost: "" as unknown as number,
          cache_creation_input_token_cost: "" as unknown as number
        }
      },
      "x-empty",
      "https://litellm.example/prices.json"
    );
    expect(liteEmpty).toMatchObject({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it("verifies llm-fallback coerces '', booleans, null, [] to 0/1, but lands as pending_review (non-billable)", async () => {
    const modelKey = trackModel(`${RUN_TAG}-llm-model`);
    await prisma.modelPrice.create({ data: { modelKey, status: "detected" } });

    vi.stubEnv("PRICING_LLM_BASE_URL", "https://llm.invalid/v1");
    vi.stubEnv("PRICING_LLM_KEY", "sk-test");
    vi.stubEnv("PRICING_LLM_MODEL", "test-model");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        const u = String(url);
        if (u.includes("githubusercontent")) return new Response(JSON.stringify({}), { status: 200 });
        if (u.includes("openrouter")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    found: true,
                    input: null,
                    output: [],
                    cacheRead: false,
                    cacheWrite: true,
                    sourceUrl: "https://example.com/pricing"
                  })
                }
              }
            ]
          }),
          { status: 200 }
        );
      })
    );

    const llm = await lookupPriceViaLLM(modelKey);
    expect(llm).toMatchObject({ input: 0, output: 0, cacheRead: 0, cacheWrite: 1 });

    await runPriceLookups([modelKey]);
    const row = await prisma.modelPrice.findUnique({ where: { modelKey } });
    // LLM fallback always lands in pending_review, NOT auto_applied
    expect(row?.status).toBe("pending_review");
    expect(Number(row?.input)).toBe(0);
    expect(Number(row?.cacheWrite)).toBe(1);

    // Confirm pending_review is NOT billable in loadEffectivePrices
    const effective = await loadEffectivePrices();
    expect(effective[modelKey]).toBeUndefined();
  });

  it("verifies runPriceLookups end-to-end auto-applies $0 into loadEffectivePrices when OpenRouter returns empty strings", async () => {
    const modelKey = trackModel(`openai/gpt-${RUN_TAG}`);
    await prisma.modelPrice.create({ data: { modelKey, status: "detected" } });

    // Use openai/gpt-... -> vendorFamily("openai/...") is null unless bare gpt-...
    const bareModelKey = trackModel(`gpt-${RUN_TAG}`);
    await prisma.modelPrice.create({ data: { modelKey: bareModelKey, status: "detected" } });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) => {
        const u = String(url);
        if (u.includes("githubusercontent")) return new Response(JSON.stringify({}), { status: 200 });
        return new Response(
          JSON.stringify({
            data: [
              {
                id: `openai/${bareModelKey}`,
                pricing: {
                  prompt: "0.000005",
                  completion: "0.000025",
                  input_cache_read: "",
                  input_cache_write: "   "
                }
              }
            ]
          }),
          { status: 200 }
        );
      })
    );

    await runPriceLookups([bareModelKey]);
    const row = await prisma.modelPrice.findUnique({ where: { modelKey: bareModelKey } });
    expect(row?.status).toBe("auto_applied");
    expect(Number(row?.cacheRead)).toBe(0);
    expect(Number(row?.cacheWrite)).toBe(0);

    const effective = await loadEffectivePrices();
    expect(effective[bareModelKey]).toEqual({
      input: 5,
      output: 25,
      cacheRead: 0,
      cacheWrite: 0
    });
  });
});
