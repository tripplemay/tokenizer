import { auth } from "@/auth";
import { prisma } from "@/server/db";
import { getBudgetStatuses } from "@/server/budgets";
import { invalidateUserBudgetsCache } from "@/server/fresh-cache";
import { isBudgetScopeType, normalizeBudgetCapUsd } from "@/shared/budget";
import { normalizeModelKey } from "@/shared/model-pricing";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = { "cache-control": "no-store" } as const;

export async function GET() {
  const session = await auth();
  if (!session?.user?.id) {
    return Response.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE_HEADERS });
  }
  const budgets = await getBudgetStatuses(session.user.id, { includeDisabled: true });
  return Response.json({ budgets }, { status: 200, headers: NO_STORE_HEADERS });
}

export async function POST(request: Request) {
  const session = await auth();
  if (!session?.user?.id) {
    return Response.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE_HEADERS });
  }
  const userId = session.user.id;
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") {
    return Response.json({ error: "invalid_body" }, { status: 400, headers: NO_STORE_HEADERS });
  }

  if (!isBudgetScopeType(body.scopeType)) {
    return Response.json({ error: "invalid_scope_type" }, { status: 400, headers: NO_STORE_HEADERS });
  }
  const scopeType = body.scopeType;

  const monthlyCapUsd = normalizeBudgetCapUsd(body.monthlyCapUsd);
  if (monthlyCapUsd === null) {
    return Response.json({ error: "invalid_monthly_cap" }, { status: 400, headers: NO_STORE_HEADERS });
  }

  const enabled = body.enabled === undefined ? true : body.enabled;
  if (typeof enabled !== "boolean") {
    return Response.json({ error: "invalid_enabled" }, { status: 400, headers: NO_STORE_HEADERS });
  }

  let scopeKey = "";
  if (scopeType === "project") {
    const rawProjectId = typeof body.scopeKey === "string" ? body.scopeKey.trim() : "";
    if (!rawProjectId) {
      return Response.json({ error: "invalid_scope_key" }, { status: 400, headers: NO_STORE_HEADERS });
    }
    const project = await prisma.project.findFirst({
      where: { id: rawProjectId, userId },
      select: { id: true }
    });
    if (!project) {
      return Response.json({ error: "project_not_found" }, { status: 404, headers: NO_STORE_HEADERS });
    }
    scopeKey = project.id;
  } else if (scopeType === "model") {
    const rawModel = typeof body.scopeKey === "string" ? body.scopeKey.trim() : "";
    const normalized = normalizeModelKey(rawModel);
    if (!normalized) {
      return Response.json({ error: "invalid_scope_key" }, { status: 400, headers: NO_STORE_HEADERS });
    }
    scopeKey = normalized;
  }

  const saved = await prisma.budget.upsert({
    where: { userId_scopeType_scopeKey: { userId, scopeType, scopeKey } },
    create: { userId, scopeType, scopeKey, monthlyCapUsd, enabled },
    update: { monthlyCapUsd, enabled }
  });
  invalidateUserBudgetsCache(userId);

  return Response.json(
    {
      budget: {
        id: saved.id,
        scopeType: saved.scopeType,
        scopeKey: saved.scopeKey,
        monthlyCapUsd: Number(saved.monthlyCapUsd),
        enabled: saved.enabled
      }
    },
    { status: 200, headers: NO_STORE_HEADERS }
  );
}
