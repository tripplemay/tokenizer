import { auth } from "@/auth";
import { getBreakdown, getDailySummary, getDeviceSummary, getProjectSummary, getSummary } from "@/server/summaries";
import { getUserTimezone } from "@/server/timezone";

export const dynamic = "force-dynamic";

export async function GET() {
  const session = await auth();
  if (!session?.user?.id) return Response.json({ error: "unauthorized" }, { status: 401 });
  const tenantId = session.user.id;
  const tz = await getUserTimezone(tenantId);
  const [summary, projects, daily, sources, models, devices] = await Promise.all([
    getSummary(tenantId),
    getProjectSummary(tenantId),
    getDailySummary(tenantId, "all", tz),
    getBreakdown(tenantId, "source"),
    getBreakdown(tenantId, "model"),
    getDeviceSummary(tenantId)
  ]);
  return Response.json({ summary, projects, daily, sources, models, devices });
}
