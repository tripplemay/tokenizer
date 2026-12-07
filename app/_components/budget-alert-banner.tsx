import Link from "next/link";
import { MdWarningAmber } from "react-icons/md";
import { getTranslations } from "next-intl/server";
import type { BudgetStatus } from "@/shared/budget";
import { formatUsd } from "@/shared/format";

export function shouldRenderBudgetBanner(statuses: readonly BudgetStatus[]): boolean {
  return statuses.some((status) => status.enabled && status.level !== "ok");
}

export function selectBannerBudgets(statuses: readonly BudgetStatus[]): BudgetStatus[] {
  return statuses
    .filter((status) => status.enabled && status.level !== "ok")
    .sort((a, b) => b.ratio - a.ratio);
}

function formatScopeDisplay(status: BudgetStatus, globalLabel: string): string {
  if (status.scopeType === "user") return globalLabel;
  return status.scopeLabel || status.scopeKey;
}

export async function BudgetAlertBanner({ statuses }: { statuses: readonly BudgetStatus[] }) {
  const breached = selectBannerBudgets(statuses);
  if (breached.length === 0) return null;

  const t = await getTranslations();
  const hasCritical = breached.some((item) => item.level === "crit" || item.level === "over");
  const containerClass = hasCritical
    ? "border-red-200 bg-red-50 dark:border-red-500/30 dark:bg-red-500/10"
    : "border-amber-200 bg-amber-50 dark:border-amber-500/30 dark:bg-amber-500/10";
  const iconClass = hasCritical ? "text-red-600 dark:text-red-400" : "text-amber-600 dark:text-amber-400";
  const titleClass = hasCritical ? "text-red-900 dark:text-red-200" : "text-amber-900 dark:text-amber-200";
  const detailClass = hasCritical ? "text-red-800 dark:text-red-100" : "text-amber-800 dark:text-amber-100";

  const globalLabel = t("budgetBanner.globalScope");
  const top = breached[0];
  const topPercent = Math.round(top.ratio * 100);
  const topScope = formatScopeDisplay(top, globalLabel);
  const topSpent = formatUsd(top.spentUsd);
  const topCap = formatUsd(top.monthlyCapUsd);

  return (
    <div className={`rounded-2xl border px-4 py-3 ${containerClass}`}>
      <div className="flex flex-wrap items-start gap-3">
        <MdWarningAmber className={`mt-0.5 h-5 w-5 flex-shrink-0 ${iconClass}`} />
        <div className="min-w-0 flex-1">
          <p className={`text-sm font-medium ${titleClass}`}>
            {t("budgetBanner.headline", {
              scope: topScope,
              percent: topPercent,
              spent: topSpent,
              cap: topCap
            })}
            {breached.length > 1
              ? ` ${t("budgetBanner.moreCount", { count: breached.length - 1 })}`
              : ""}
          </p>
          <p className={`mt-0.5 text-xs ${detailClass}`}>
            {t("budgetBanner.estimatedNote")}
          </p>
        </div>
        <Link
          href="/budgets"
          className={`shrink-0 rounded-xl border px-3 py-1 text-xs font-semibold transition-colors ${
            hasCritical
              ? "border-red-300 text-red-900 hover:bg-red-100 dark:border-red-500/40 dark:text-red-100 dark:hover:bg-red-500/20"
              : "border-amber-300 text-amber-900 hover:bg-amber-100 dark:border-amber-500/40 dark:text-amber-100 dark:hover:bg-amber-500/20"
          }`}
        >
          {t("budgetBanner.manage")}
        </Link>
      </div>
    </div>
  );
}
