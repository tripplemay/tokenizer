import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    project: { findMany: vi.fn() },
    usageEvent: { groupBy: vi.fn() },
  },
  getEffectivePrices: vi.fn(),
}));

vi.mock("@/server/db", () => ({ prisma: mocks.prisma }));
vi.mock("@/server/model-prices", () => ({ getEffectivePrices: mocks.getEffectivePrices }));
vi.mock("next/cache", () => ({
  unstable_cache: (fn: (...args: unknown[]) => unknown) => fn,
}));

import { getProjectSummary } from "../../src/server/summaries";

describe("getProjectSummary gitOnly pre-TopK filtering (F-34)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getEffectivePrices.mockResolvedValue({});
  });

  it("filters groupBy where clause to Git projects before take:20 so #41+ Git projects are not dropped", async () => {
    mocks.prisma.project.findMany
      // 1st call: pre-filter query for Git-backed projects of the tenant
      .mockResolvedValueOnce([
        { id: "p-git-rank-45", repoKey: "github.com/org/repo" },
        { id: "p-blank-key", repoKey: "   " },
      ])
      // 2nd call: metadata hydration after groupBy
      .mockResolvedValueOnce([
        {
          id: "p-git-rank-45",
          name: "deep-ranked-git-repo",
          workspacePath: "/work/repo",
          repoKey: "github.com/org/repo",
          repoRemote: "git@github.com:org/repo.git",
        },
      ]);

    mocks.prisma.usageEvent.groupBy
      .mockResolvedValueOnce([
        {
          projectId: "p-git-rank-45",
          _sum: {
            totalTokens: 500,
            inputTokens: 400,
            outputTokens: 100,
            cachedInputTokens: 0,
            cacheWriteTokens: 0,
          },
          _max: { occurredAt: new Date("2026-12-08T12:00:00Z") },
          _count: 2,
        },
      ])
      .mockResolvedValueOnce([
        {
          projectId: "p-git-rank-45",
          model: null,
          _sum: { inputTokens: 400, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 100 },
        },
      ]);

    const res = await getProjectSummary("tenant-f34", "all", "gitOnly");
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({
      projectId: "p-git-rank-45",
      name: "deep-ranked-git-repo",
      repoKey: "github.com/org/repo",
    });
    expect(mocks.prisma.usageEvent.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        by: ["projectId"],
        where: expect.objectContaining({
          userId: "tenant-f34",
          projectId: { in: ["p-git-rank-45"] },
        }),
        take: 20,
      })
    );
  });

  it("short-circuits without hitting usageEvent.groupBy when tenant has zero Git projects", async () => {
    mocks.prisma.project.findMany.mockResolvedValueOnce([{ id: "p-local", repoKey: "" }]);

    const res = await getProjectSummary("tenant-no-git", "7d", "gitOnly");
    expect(res).toEqual([]);
    expect(mocks.prisma.usageEvent.groupBy).not.toHaveBeenCalled();
  });
});
