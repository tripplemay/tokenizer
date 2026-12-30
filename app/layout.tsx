import "./globals.css";
import "@/styles/App.css";
import "@/styles/index.css";
import type { Metadata } from "next";
import { cookies } from "next/headers";
import { NextIntlClientProvider } from "next-intl";
import { getLocale, getMessages } from "next-intl/server";
import { AdminShell } from "./admin-shell";
import { AuthProvider } from "./session-provider";
import { getRequestSession } from "@/server/auth-session";
import { getCachedAgentUpdateSummary, INSTALL_COMMANDS } from "@/server/agent-version";
import { getBudgetStatuses } from "@/server/budgets";
import { getUserTimezone, getUserTimezonePreference } from "@/server/timezone";
import { DEFAULT_TIMEZONE, type TimezoneMode } from "@/shared/timezone";
import { latestAgentReleaseHighlights } from "@/shared/agent-release-version";
import { pickClientMessages } from "@/shared/client-messages";
import { resolveInitialTheme, THEME_BOOTSTRAP_SCRIPT, THEME_COOKIE_NAME } from "@/shared/theme";
import { BudgetAlertBanner, shouldRenderBudgetBanner } from "./_components/budget-alert-banner";
import { shouldRenderUpgradeBanner, UpgradeBanner } from "./_components/upgrade-banner";

export const metadata: Metadata = {
  title: "Tokenizer",
  description: "Coding token usage tracker"
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const [locale, messages, session, cookieStore] = await Promise.all([
    getLocale(),
    getMessages(),
    getRequestSession(),
    cookies()
  ]);
  const initialTheme = resolveInitialTheme(cookieStore.get(THEME_COOKIE_NAME)?.value);
  const clientMessages = pickClientMessages(messages);
  const userId = session?.user?.id;
  const [updateSummary, timezonePref, effectiveTimezone, budgetStatuses] = userId
    ? await Promise.all([
        getCachedAgentUpdateSummary(userId),
        getUserTimezonePreference(userId),
        getUserTimezone(userId),
        getBudgetStatuses(userId)
      ])
    : [null, { timezone: null, mode: "auto" as TimezoneMode }, DEFAULT_TIMEZONE, []];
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
    <html
      lang={locale}
      className={initialTheme === "dark" ? "dark" : undefined}
      suppressHydrationWarning
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP_SCRIPT }} />
      </head>
      <body id="root">
        <NextIntlClientProvider locale={locale} messages={clientMessages}>
          <AuthProvider session={session}>
            <AdminShell
              banner={banner}
              initialTimezone={timezonePref.timezone}
              initialEffectiveTimezone={effectiveTimezone}
              initialTimezoneMode={timezonePref.mode}
            >
              {children}
            </AdminShell>
          </AuthProvider>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
