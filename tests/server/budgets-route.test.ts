import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  budgetUpsert: vi.fn(),
  budgetFindFirst: vi.fn(),
  budgetUpdate: vi.fn(),
  budgetDeleteMany: vi.fn(),
  projectFindFirst: vi.fn(),
  getBudgetStatuses: vi.fn(),
  invalidateUserBudgetsCache: vi.fn()
}));

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/server/db", () => ({
  prisma: {
    budget: {
      upsert: mocks.budgetUpsert,
      findFirst: mocks.budgetFindFirst,
      update: mocks.budgetUpdate,
      deleteMany: mocks.budgetDeleteMany
    },
    project: {
      findFirst: mocks.projectFindFirst
    }
  }
}));
vi.mock("@/server/budgets", () => ({ getBudgetStatuses: mocks.getBudgetStatuses }));
vi.mock("@/server/fresh-cache", () => ({ invalidateUserBudgetsCache: mocks.invalidateUserBudgetsCache }));

import { GET, POST } from "../../app/api/budgets/route";
import { DELETE, PATCH } from "../../app/api/budgets/[id]/route";

describe("budget CRUD API routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue({ user: { id: "user-1" } });
    mocks.getBudgetStatuses.mockResolvedValue([]);
    mocks.projectFindFirst.mockResolvedValue({ id: "proj-1" });
    mocks.budgetUpsert.mockResolvedValue({
      id: "b-1",
      scopeType: "model",
      scopeKey: "claude-sonnet-4-5",
      monthlyCapUsd: "25.00",
      enabled: true
    });
    mocks.budgetFindFirst.mockResolvedValue({ id: "b-1" });
    mocks.budgetUpdate.mockResolvedValue({
      id: "b-1",
      scopeType: "user",
      scopeKey: "",
      monthlyCapUsd: "40.00",
      enabled: false
    });
    mocks.budgetDeleteMany.mockResolvedValue({ count: 1 });
  });

  it("returns 401 JSON when unauthenticated", async () => {
    mocks.auth.mockResolvedValue(null);
    expect((await GET()).status).toBe(401);
    expect(
      (await POST(new Request("http://localhost/api/budgets", { method: "POST", body: JSON.stringify({}) }))).status
    ).toBe(401);
    expect(
      (
        await PATCH(
          new Request("http://localhost/api/budgets/b-1", { method: "PATCH", body: JSON.stringify({ enabled: false }) }),
          { params: Promise.resolve({ id: "b-1" }) }
        )
      ).status
    ).toBe(401);
    expect(
      (await DELETE(new Request("http://localhost/api/budgets/b-1", { method: "DELETE" }), { params: Promise.resolve({ id: "b-1" }) })).status
    ).toBe(401);
  });

  it("validates scopeType, monthlyCapUsd, project ownership, and normalizes model scopeKey on POST", async () => {
    const badCap = await POST(
      new Request("http://localhost/api/budgets", {
        method: "POST",
        body: JSON.stringify({ scopeType: "user", monthlyCapUsd: -5 })
      })
    );
    expect(badCap.status).toBe(400);

    const badScope = await POST(
      new Request("http://localhost/api/budgets", {
        method: "POST",
        body: JSON.stringify({ scopeType: "device", monthlyCapUsd: 10 })
      })
    );
    expect(badScope.status).toBe(400);

    mocks.projectFindFirst.mockResolvedValueOnce(null);
    const foreignProject = await POST(
      new Request("http://localhost/api/budgets", {
        method: "POST",
        body: JSON.stringify({ scopeType: "project", scopeKey: "foreign-proj", monthlyCapUsd: 10 })
      })
    );
    expect(foreignProject.status).toBe(404);

    const ok = await POST(
      new Request("http://localhost/api/budgets", {
        method: "POST",
        body: JSON.stringify({ scopeType: "model", scopeKey: "claude-sonnet-4-5-20250929", monthlyCapUsd: 25 })
      })
    );
    expect(ok.status).toBe(200);
    expect(mocks.budgetUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId_scopeType_scopeKey: { userId: "user-1", scopeType: "model", scopeKey: "claude-sonnet-4-5" } }
      })
    );
    expect(mocks.invalidateUserBudgetsCache).toHaveBeenCalledWith("user-1");
  });

  it("enforces tenant ownership (404) and invalidates cache on PATCH and DELETE", async () => {
    mocks.budgetFindFirst.mockResolvedValueOnce(null);
    const patchForeign = await PATCH(
      new Request("http://localhost/api/budgets/other", { method: "PATCH", body: JSON.stringify({ monthlyCapUsd: 40 }) }),
      { params: Promise.resolve({ id: "other" }) }
    );
    expect(patchForeign.status).toBe(404);

    const patchOk = await PATCH(
      new Request("http://localhost/api/budgets/b-1", {
        method: "PATCH",
        body: JSON.stringify({ monthlyCapUsd: 40, enabled: false })
      }),
      { params: Promise.resolve({ id: "b-1" }) }
    );
    expect(patchOk.status).toBe(200);
    expect((await patchOk.json()).budget.monthlyCapUsd).toBe(40);
    expect(mocks.invalidateUserBudgetsCache).toHaveBeenCalledWith("user-1");

    mocks.budgetDeleteMany.mockResolvedValueOnce({ count: 0 });
    const deleteForeign = await DELETE(
      new Request("http://localhost/api/budgets/other", { method: "DELETE" }),
      { params: Promise.resolve({ id: "other" }) }
    );
    expect(deleteForeign.status).toBe(404);

    const deleteOk = await DELETE(
      new Request("http://localhost/api/budgets/b-1", { method: "DELETE" }),
      { params: Promise.resolve({ id: "b-1" }) }
    );
    expect(deleteOk.status).toBe(200);
    expect(mocks.invalidateUserBudgetsCache).toHaveBeenCalledTimes(2);
  });
});
