import { NextRequest } from "next/server";
import { requireSession } from "@/server/auth-session";
import { getSubscriptionEquivalentMonthly } from "@/server/subscription-equivalent";

export const dynamic = "force-dynamic";

export async function GET(_request: NextRequest) {
  const session = await requireSession();
  const data = await getSubscriptionEquivalentMonthly(session.user.id);
  return Response.json(data);
}
