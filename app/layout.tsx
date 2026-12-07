import "./globals.css";
import "@/styles/App.css";
import "@/styles/index.css";
import type { Metadata } from "next";
import { NextIntlClientProvider } from "next-intl";
import { getLocale, getMessages } from "next-intl/server";
import { AdminShell } from "./admin-shell";
import { AuthProvider } from "./session-provider";
import { getRequestSession } from "@/server/auth-session";
import { getCachedAgentUpdateSummary, INSTALL_COMMANDS } from "@/server/agent-version";
import { getBudgetStatuses } from "@/server/budgets";
import { getStoredUserTimezone } from "@/server/timezone";
import { latestAgentReleaseHighlights } from "@/shared/agent-release-version";
import { BudgetAlertBanner, shouldRenderBudgetBanner } from "./_components/budget-alert-banner";
import { shouldRenderUpgradeBanner, UpgradeBanner } from "./_components/upgrade-banner";

export const metadata: Metadata = {
  title: "Tokenizer",
  description: "Coding token usage tracker"
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const locale = await getLocale();
  const messages = await getMessages();
  const session = await getRequestSession();
  const userId = session?.user?.id;
  const [updateSummary, storedTimezone, budgetStatuses] = userId
    ? await Promise.all([
        getCachedAgentUpdateSummary(userId),
        getStoredUserTimezone(userId),
        getBudgetStatuses(userId)
      ])
    : [null, null, []];
  const showUpgrade = Boolean(
    updateSummary && shouldRenderUpgradeBanner(updateSummary.outdatedCount, updateSummary.unknownCount)
  );
  const showBudget = budgetStatuses.length > 0 && shouldRenderBudgetBanner(budgetStatuses);
  const banner = showUpgrade || showBudget
    ? (
      <div className="space-y-2">
        {showUpgrade && updateSummary ? (
          <UpgradeBanner
            outdatedCount={updateSummary.outdatedCount}
            unknownCount={updateSummary.unknownCount}
            latestRelease={updateSummary.latestRelease}
            highlights={latestAgentReleaseHighlights(locale)}
            commands={INSTALL_COMMANDS}
          />
        ) : null}
        {showBudget ? <BudgetAlertBanner statuses={budgetStatuses} /> : null}
      </div>
    )
    : null;
  return (
    <html lang={locale}>
      <body id="root">
        <NextIntlClientProvider locale={locale} messages={messages}>
          <AuthProvider session={session}>
            <AdminShell banner={banner} initialTimezone={storedTimezone}>
              {children}
            </AdminShell>
          </AuthProvider>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
