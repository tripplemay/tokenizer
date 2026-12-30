import Link from "next/link";
import { getTranslations } from "next-intl/server";
import {
  MdArrowBack,
  MdArrowForward,
  MdInsights,
  MdOpenInNew,
  MdWarning
} from "react-icons/md";
import Card from "@/components/card";
import {
  formatAnalyticsDuration,
  type HarnessAnalyticsBatchRow,
  type HarnessAnalyticsReport
} from "@/shared/harness-analytics";
import { formatDateTimeSeconds, formatPercent, formatTokens, formatUsd } from "@/shared/format";
import { safeHttpUrl } from "@/shared/url";

type Translator = Awaited<ReturnType<typeof getTranslations>>;

function outcomeBadge(t: Translator, row: HarnessAnalyticsBatchRow) {
  if (row.isSuperseded) {
    return (
      <span className="inline-flex rounded-full bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-600 dark:bg-white/10 dark:text-gray-300">
        {t("badge.superseded")}
      </span>
    );
  }
  if (row.isEvaluatorOnly) {
    return (
      <span className="inline-flex rounded-full bg-indigo-50 px-2 py-0.5 text-xs font-medium text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300">
        {t("badge.evaluatorOnly")}
      </span>
    );
  }
  if (row.isFirstPass) {
    return (
      <span className="inline-flex rounded-full bg-green-100 px-2 py-0.5 text-xs font-medium text-green-700 dark:bg-green-500/15 dark:text-green-300">
        {t("badge.firstPass")}
      </span>
    );
  }
  return (
    <span className="inline-flex rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-700 dark:bg-amber-500/15 dark:text-amber-300">
      {t("badge.reworked")}
    </span>
  );
}

export async function HarnessAnalyticsContent({
  report,
  timezone
}: {
  report: HarnessAnalyticsReport;
  timezone: string;
}) {
  const [t, rootT] = await Promise.all([
    getTranslations("harness.analytics"),
    getTranslations()
  ]);
  const { summary, projects } = report;
  const showCost = summary.costAvailable;
  const showDuration = summary.durationAvailable;

  const firstPassLabel =
    summary.firstPassRate !== null && summary.eligibleDoneCount > 0
      ? formatPercent(summary.firstPassCount, summary.eligibleDoneCount)
      : "—";
  const avgFixLabel = summary.avgFixRounds !== null ? summary.avgFixRounds.toFixed(2) : "—";
  const costPerFeatureLabel =
    summary.avgCostPerFeatureUsd !== null ? formatUsd(summary.avgCostPerFeatureUsd) : "—";

  const bucketLabels = [
    t("histogram.bucket0", { count: summary.fixRoundsHistogram[0]?.count ?? 0 }),
    t("histogram.bucket1", { count: summary.fixRoundsHistogram[1]?.count ?? 0 }),
    t("histogram.bucket2", { count: summary.fixRoundsHistogram[2]?.count ?? 0 }),
    t("histogram.bucket3Plus", { count: summary.fixRoundsHistogram[3]?.count ?? 0 })
  ];

  return (
    <div className="mt-3 min-w-0 space-y-5">
      <header className="border-b border-gray-200 pb-4 dark:border-white/10">
        <Link
          href="/harness"
          className="inline-flex items-center gap-1 text-xs font-medium text-brand-500 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
        >
          <MdArrowBack className="h-4 w-4" />
          {t("back")}
        </Link>
        <h1 className="mt-2 flex items-center gap-2 text-2xl font-bold text-navy-700 dark:text-white">
          <MdInsights className="h-6 w-6 text-brand-500" />
          {t("title")}
        </h1>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t("subtitle")}</p>
        <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{rootT("timezone.note", { tz: timezone })}</p>
      </header>

      {report.truncated ? (
        <p className="text-xs text-amber-700 dark:text-amber-300">
          {t("truncated", { limit: report.limit })}
        </p>
      ) : null}

      {summary.totalArchived === 0 ? (
        <Card extra="!p-6">
          <p className="text-sm text-gray-600 dark:text-gray-300">{t("empty")}</p>
        </Card>
      ) : (
        <>
          <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <Card extra="!p-4">
              <p className="text-xs font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                {t("kpi.firstPassRate")}
              </p>
              <p className="mt-2 text-2xl font-bold text-navy-700 dark:text-white">{firstPassLabel}</p>
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                {summary.eligibleDoneCount > 0
                  ? t("kpi.firstPassSub", {
                      passed: summary.firstPassCount,
                      total: summary.eligibleDoneCount,
                      evaluatorOnly: summary.evaluatorOnlyCount,
                      superseded: summary.supersededCount
                    })
                  : t("kpi.noData")}
              </p>
            </Card>

            <Card extra="!p-4">
              <p className="text-xs font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                {t("kpi.avgFixRounds")}
              </p>
              <p className="mt-2 text-2xl font-bold text-navy-700 dark:text-white">{avgFixLabel}</p>
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                {summary.maxFixRounds !== null
                  ? t("kpi.fixRoundsSub", { max: summary.maxFixRounds })
                  : t("kpi.noData")}
              </p>
              {summary.eligibleDoneCount > 0 ? (
                <div className="mt-2 flex flex-wrap gap-1.5" aria-label={t("histogram.title", { total: summary.eligibleDoneCount })}>
                  {bucketLabels.map((label, idx) => (
                    <span
                      key={idx}
                      className="rounded bg-gray-100 px-1.5 py-0.5 font-mono text-[11px] text-gray-600 dark:bg-white/10 dark:text-gray-300"
                    >
                      {label}
                    </span>
                  ))}
                </div>
              ) : null}
            </Card>

            <Card extra="!p-4">
              <p className="text-xs font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                {t("kpi.archivedBatches")}
              </p>
              <p className="mt-2 text-2xl font-bold text-navy-700 dark:text-white">{summary.doneCount}</p>
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                {t("kpi.archivedSub", {
                  evaluatorOnly: summary.evaluatorOnlyCount,
                  superseded: summary.supersededCount
                })}
              </p>
            </Card>

            <Card extra="!p-4">
              <p className="text-xs font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                {t("kpi.costPerFeature")}
              </p>
              <p className="mt-2 text-2xl font-bold text-navy-700 dark:text-white">{costPerFeatureLabel}</p>
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                {showCost && summary.totalCostUsd !== null
                  ? t("kpi.costPerFeatureSub", {
                      count: summary.totalPricedBatches,
                      totalCost: formatUsd(summary.totalCostUsd)
                    })
                  : t("kpi.costUnavailable")}
              </p>
            </Card>
          </section>

          {summary.hasUnpricedUsage ? (
            <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50/70 px-3 py-2 text-xs text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-300">
              <MdWarning className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{t("unpricedNotice", { tokens: formatTokens(summary.unpricedComputeTokens) })}</span>
            </div>
          ) : null}

          <div className="space-y-4">
            {projects.map((group) => {
              const groupRate =
                group.summary.firstPassRate !== null && group.summary.eligibleDoneCount > 0
                  ? formatPercent(group.summary.firstPassCount, group.summary.eligibleDoneCount)
                  : "—";
              return (
                <Card key={group.harnessProjectId} extra="!p-5">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-200 pb-3 dark:border-white/10">
                    <div className="min-w-0">
                      <Link
                        href={`/harness/${encodeURIComponent(group.harnessProjectId)}?view=history`}
                        className="group inline-flex items-center gap-1 font-bold text-navy-700 hover:underline dark:text-white"
                      >
                        <span className="break-words">{group.projectName}</span>
                        <MdArrowForward className="h-4 w-4 shrink-0 text-gray-300 transition group-hover:translate-x-0.5 group-hover:text-brand-500" />
                      </Link>
                      <p className="mt-0.5 break-all font-mono text-xs text-gray-400">{group.repoKey}</p>
                    </div>
                    <div className="flex flex-wrap items-center gap-3 text-xs text-gray-500 dark:text-gray-400">
                      <span>{t("project.batchesCount", { count: group.batches.length, rate: groupRate })}</span>
                      <Link
                        href={`/harness/${encodeURIComponent(group.harnessProjectId)}?view=history`}
                        className="font-medium text-brand-500 hover:underline"
                      >
                        {t("project.openHistory")}
                      </Link>
                    </div>
                  </div>

                  <div className="mt-3 max-w-full overflow-x-auto">
                    <table className="w-full min-w-[680px] text-left text-xs">
                      <thead className="uppercase text-gray-500 dark:text-gray-400">
                        <tr>
                          <th className="py-2 pr-3">{t("col.batch")}</th>
                          <th className="py-2 pr-3">{t("col.outcome")}</th>
                          <th className="py-2 pr-3">{t("col.fixRounds")}</th>
                          <th className="py-2 pr-3">{t("col.features")}</th>
                          <th className="py-2 pr-3">{t("col.signoff")}</th>
                          {showCost ? <th className="py-2 pr-3 text-right">{t("col.cost")}</th> : null}
                          {showDuration ? <th className="py-2 pr-3 text-right">{t("col.duration")}</th> : null}
                          <th className="py-2 text-right">{t("col.archivedAt")}</th>
                        </tr>
                      </thead>
                      <tbody className="text-navy-700 dark:text-white">
                        {group.batches.map((row) => {
                          const safeDash = safeHttpUrl(row.dashboardUrl);
                          return (
                            <tr key={row.id} className="border-t border-gray-200 dark:border-white/10">
                              <td className="py-2.5 pr-3 font-mono font-semibold">{row.batch}</td>
                              <td className="py-2.5 pr-3">{outcomeBadge(t, row)}</td>
                              <td className="py-2.5 pr-3 font-mono">{row.fixRounds}</td>
                              <td className="py-2.5 pr-3 font-mono">
                                {row.completedCount}/{row.totalCount}
                              </td>
                              <td className="py-2.5 pr-3">
                                <span
                                  className={row.hasSignoff ? "text-green-700 dark:text-green-300" : "text-gray-400"}
                                  title={row.signoff ?? undefined}
                                >
                                  {row.hasSignoff ? t("signoffPresent") : t("signoffMissing")}
                                </span>
                                {safeDash ? (
                                  <a
                                    href={safeDash}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="ml-1.5 inline-flex align-middle text-brand-500 hover:underline"
                                  >
                                    <MdOpenInNew className="h-3.5 w-3.5" />
                                  </a>
                                ) : null}
                              </td>
                              {showCost ? (
                                <td className="py-2.5 pr-3 text-right font-mono">
                                  {row.costUsd !== null ? (
                                    <div>
                                      <span>{formatUsd(row.costUsd)}</span>
                                      {row.costPerFeatureUsd !== null ? (
                                        <span className="block text-[11px] text-gray-500 dark:text-gray-400">
                                          {t("costPerFeatureInline", {
                                            perFeature: formatUsd(row.costPerFeatureUsd)
                                          })}
                                        </span>
                                      ) : null}
                                    </div>
                                  ) : (
                                    "—"
                                  )}
                                </td>
                              ) : null}
                              {showDuration ? (
                                <td className="py-2.5 pr-3 text-right font-mono">
                                  {row.durationMs !== null ? formatAnalyticsDuration(row.durationMs) : "—"}
                                </td>
                              ) : null}
                              <td className="whitespace-nowrap py-2.5 text-right font-mono text-gray-500 dark:text-gray-400">
                                {formatDateTimeSeconds(row.archivedAtIso, timezone)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </Card>
              );
            })}
          </div>

          <p className="text-xs text-gray-500 dark:text-gray-400">{t("precisionNote")}</p>
        </>
      )}
    </div>
  );
}
