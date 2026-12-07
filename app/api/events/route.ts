import { NextRequest } from "next/server";
import { auth } from "@/auth";
import { prisma } from "@/server/db";

export const dynamic = "force-dynamic";

const DEFAULT_EVENTS_TAKE = 100;
const MAX_EVENTS_TAKE = 500;

function parseEventsTake(raw: string | null): number {
  if (raw === null || raw.trim() === "") return DEFAULT_EVENTS_TAKE;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_EVENTS_TAKE;
  const integer = Math.trunc(parsed);
  if (integer < 1) return DEFAULT_EVENTS_TAKE;
  return Math.min(integer, MAX_EVENTS_TAKE);
}

export async function GET(request: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) return Response.json({ error: "unauthorized" }, { status: 401 });
  const take = parseEventsTake(request.nextUrl.searchParams.get("take"));
  const events = await prisma.usageEvent.findMany({
    where: { userId: session.user.id },
    take,
    orderBy: { occurredAt: "desc" },
    include: { project: true }
  });
  return Response.json({ events });
}
