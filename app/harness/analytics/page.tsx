import { requireSession } from "@/server/auth-session";
import { getHarnessAnalytics } from "@/server/harness-analytics";
import { getUserTimezone } from "@/server/timezone";
import { HarnessAnalyticsContent } from "./analytics-view";

export const dynamic = "force-dynamic";

export default async function HarnessAnalyticsPage() {
  const session = await requireSession("/harness/analytics");
  const userId = session.user.id;
  const [report, timezone] = await Promise.all([
    getHarnessAnalytics(userId),
    getUserTimezone(userId)
  ]);

  return <HarnessAnalyticsContent report={report} timezone={timezone} />;
}
