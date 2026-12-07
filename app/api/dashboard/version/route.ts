import { auth } from "@/auth";
import { getDashboardVersion } from "@/server/fresh-cache";

export const dynamic = "force-dynamic";

export async function GET() {
  const session = await auth();
  if (!session?.user?.id) {
    return Response.json(
      { error: "unauthorized" },
      { status: 401, headers: { "Cache-Control": "private, no-store, max-age=0" } }
    );
  }

  return Response.json(
    { version: getDashboardVersion(session.user.id) },
    { headers: { "Cache-Control": "private, no-store, max-age=0" } }
  );
}
