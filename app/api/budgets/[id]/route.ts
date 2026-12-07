import { auth } from "@/auth";
import { prisma } from "@/server/db";
import { invalidateUserBudgetsCache } from "@/server/fresh-cache";
import { normalizeBudgetCapUsd } from "@/shared/budget";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = { "cache-control": "no-store" } as const;

type RouteContext = {
  params: Promise<{ id: string }>;
};

export async function PATCH(request: Request, context: RouteContext) {
  const session = await auth();
  if (!session?.user?.id) {
    return Response.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE_HEADERS });
  }
  const userId = session.user.id;
  const { id } = await context.params;
  if (!id) {
    return Response.json({ error: "invalid_id" }, { status: 400, headers: NO_STORE_HEADERS });
  }

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") {
    return Response.json({ error: "invalid_body" }, { status: 400, headers: NO_STORE_HEADERS });
  }

  const data: { monthlyCapUsd?: number; enabled?: boolean } = {};
  if (body.monthlyCapUsd !== undefined) {
    const cap = normalizeBudgetCapUsd(body.monthlyCapUsd);
    if (cap === null) {
      return Response.json({ error: "invalid_monthly_cap" }, { status: 400, headers: NO_STORE_HEADERS });
    }
    data.monthlyCapUsd = cap;
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") {
      return Response.json({ error: "invalid_enabled" }, { status: 400, headers: NO_STORE_HEADERS });
    }
    data.enabled = body.enabled;
  }

  if (data.monthlyCapUsd === undefined && data.enabled === undefined) {
    return Response.json({ error: "no_updates" }, { status: 400, headers: NO_STORE_HEADERS });
  }

  const existing = await prisma.budget.findFirst({
    where: { id, userId },
    select: { id: true }
  });
  if (!existing) {
    return Response.json({ error: "not_found" }, { status: 404, headers: NO_STORE_HEADERS });
  }

  const updated = await prisma.budget.update({
    where: { id: existing.id },
    data
  });
  invalidateUserBudgetsCache(userId);

  return Response.json(
    {
      budget: {
        id: updated.id,
        scopeType: updated.scopeType,
        scopeKey: updated.scopeKey,
        monthlyCapUsd: Number(updated.monthlyCapUsd),
        enabled: updated.enabled
      }
    },
    { status: 200, headers: NO_STORE_HEADERS }
  );
}

export async function DELETE(_request: Request, context: RouteContext) {
  const session = await auth();
  if (!session?.user?.id) {
    return Response.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE_HEADERS });
  }
  const userId = session.user.id;
  const { id } = await context.params;
  if (!id) {
    return Response.json({ error: "invalid_id" }, { status: 400, headers: NO_STORE_HEADERS });
  }

  const result = await prisma.budget.deleteMany({
    where: { id, userId }
  });
  if (result.count === 0) {
    return Response.json({ error: "not_found" }, { status: 404, headers: NO_STORE_HEADERS });
  }
  invalidateUserBudgetsCache(userId);
  return Response.json({ ok: true }, { status: 200, headers: NO_STORE_HEADERS });
}
