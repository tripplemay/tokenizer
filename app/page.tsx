import { Suspense } from "react";
import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { requireSession } from "@/server/auth-session";
import { getUserTimezone } from "@/server/timezone";
import { getDashboardVersion } from "@/server/fresh-cache";
import { getQuotaLatest } from "@/server/quota";
import { getSubscriptionEquivalentMonthly } from "@/server/subscription-equivalent";
import { getBudgetStatuses } from "@/server/budgets";
import type { BudgetLevel } from "@/shared/budget";
import { MdInput, MdOutput, MdCached, MdSpeed, MdSave, MdDevices, MdInsights, MdArrowUpward, MdArrowDownward, MdRemove, MdBolt, MdPaid } from "react-icons/md";
import {
  getHomepageDailyBundle,
  getHomepageOverviewBundle,
  hasAnyUsageEvent
} from "@/server/summaries";
import type { ProjectFilter, RangeOption } from "@/server/summaries";
import { buildReturnPath } from "@/shared/url";
import {
  formatDateTimeSeconds,
  formatFullNumber,
  formatPercent,
  formatRelativeTime,
  formatTokens,
  formatUsd,
  formatWowDelta
} from "@/shared/format";
import Card from "@/components/card";
import Widget from "@/components/widget/Widget";
import { DailyUsageChart } from "./daily-usage-chart";
import { DailyCostChart } from "./daily-cost-chart";
import { DailySourceChart } from "./daily-source-chart";
import { ProjectIcon } from "./_components/project-icon";
import { ModelLink } from "./_components/model-link";
import { RangeSelector } from "./_components/range-selector";
import { GitFilterToggle } from "./_components/git-filter-toggle";
import { Sparkline } from "./_components/sparkline";
import { AnimatedNumber } from "./_components/animated-number";
import { ShareBar } from "./_components/share-bar";
import { SourceCardGrid } from "./_components/source-card-grid";
import { PlatformIcon } from "./_components/platform-icon";
import { OnboardingCard } from "./_components/onboarding-card";
import { PageBanner } from "./_components/page-banner";
import { SubscriptionCard } from "./_components/subscription-card";
import { AutoRefresh } from "./_components/auto-refresh";
import { ClientRelativeTime } from "./_components/client-relative-time";
import { ClientStatusBadge } from "./_components/client-status-badge";

const AUTO_REFRESH_INTERVAL_MS = 60_000;

export const dynamic = "force-dynamic";

const HOVER_LIFT = "transition duration-200 hover:-translate-y-0.5 hover:shadow-lg";

function parseRange(raw: unknown): RangeOption {
  if (raw === "7d" || raw === "30d") return raw;
  return "all";
}

function parseGitFilter(raw: unknown): ProjectFilter {
  if (raw === "1" || raw === "gitOnly") return "gitOnly";
  return "all";
}

function rangeLabelKey(range: RangeOption): string {
  if (range === "7d") return "home.hero.rangeLabel7d";
  if (range === "30d") return "home.hero.rangeLabel30d";
  return "home.hero.rangeLabelAll";
}

type HomepageOverviewShape = Awaited<ReturnType<typeof getHomepageOverviewBundle>>;
type SummaryShape = HomepageOverviewShape["summary"];
type ProjectRow = HomepageOverviewShape["projectsAll"][number];
type DeviceRow = HomepageOverviewShape["devices"][number];
type SourceRow = HomepageOverviewShape["sources"][number];
type ModelRow = HomepageOverviewShape["models"][number];

// ---- Page entry ----------------------------------------------------------
export default async function HomePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  const range = parseRange(params.range);
  const gitFilter = parseGitFilter(params.gitOnly);

  const session = await requireSession(buildReturnPath("/", params));
  const tenantId = session.user.id;
  const dashboardVersion = getDashboardVersion(tenantId);
  const tzPromise = getUserTimezone(tenantId);
  // Warm chart daily bundle & quota snapshots in parallel with the single-pass
  // overview rollup so Suspense boundaries resolve without a serial waterfall.
  void tzPromise.then((resolvedTz) => getHomepageDailyBundle(tenantId, range, resolvedTz));
  void getQuotaLatest(tenantId);
  void getSubscriptionEquivalentMonthly(tenantId);
  const [tz, t, overview] = await Promise.all([
    tzPromise,
    getTranslations(),
    range === "all"
      ? getHomepageOverviewBundle(tenantId, range)
      : tzPromise.then((resolvedTz) => getHomepageOverviewBundle(tenantId, range, resolvedTz))
  ]);
  const { summary } = overview;

  // Fresh tenants land on a guided onboarding card instead of a wall of
  // zeros. When a narrow range (7d/30d) happens to have zero events for an
  // established tenant, keep the banner + RangeSelector so they aren't
  // misclassified as brand-new or trapped without a way back to All.
  if (summary.eventCount === 0) {
    const isFreshAccount = range === "all" || !(await hasAnyUsageEvent(tenantId));
    if (isFreshAccount) {
      return (
        <div className="space-y-6">
          <AutoRefresh
            intervalMs={AUTO_REFRESH_INTERVAL_MS}
            versionUrl="/api/dashboard/version"
            initialVersion={dashboardVersion}
            versionPollMs={15_000}
          />
          <OnboardingCard />
        </div>
      );
    }
    const allRangeHref = gitFilter === "gitOnly" ? "/?range=all&gitOnly=1" : "/?range=all";
    return (
      <div className="space-y-6">
        <AutoRefresh
          intervalMs={AUTO_REFRESH_INTERVAL_MS}
          versionUrl="/api/dashboard/version"
          initialVersion={dashboardVersion}
          versionPollMs={15_000}
        />
        <PageBanner
          title={t("home.title")}
          note={<p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t("timezone.note", { tz })}</p>}
          rightSlot={
            <RangeSelector
              current={range}
              searchParams={params}
              labels={{
                sevenDay: t("home.range.sevenDay"),
                thirtyDay: t("home.range.thirtyDay"),
                all: t("home.range.all")
              }}
            />
          }
        />
        <Card extra="p-8 text-center">
          <h2 className="text-lg font-bold text-navy-700 dark:text-white">{t("home.emptyRange.title")}</h2>
          <p className="mx-auto mt-2 max-w-md text-sm text-gray-600 dark:text-gray-400">
            {t("home.emptyRange.description")}
          </p>
          <div className="mt-5">
            <Link
              href={allRangeHref}
              className="inline-flex items-center rounded-lg bg-brand-500 px-4 py-2 text-sm font-medium text-white transition hover:bg-brand-600"
            >
              {t("home.emptyRange.showAll")}
            </Link>
          </div>
        </Card>
      </div>
    );
  }

  const rangeLabel = t(rangeLabelKey(range));
  const tRelative = t as (key: string, values?: Record<string, string | number>) => string;

  return (
    <div className="space-y-6">
      {/* Keep KPI cards, charts and device status live without a manual reload. */}
      <AutoRefresh
        intervalMs={AUTO_REFRESH_INTERVAL_MS}
        versionUrl="/api/dashboard/version"
        initialVersion={dashboardVersion}
        versionPollMs={15_000}
      />
      <PageBanner
        title={t("home.title")}
        note={<p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t("timezone.note", { tz })}</p>}
        rightSlot={
          <RangeSelector
            current={range}
            searchParams={params}
            labels={{
              sevenDay: t("home.range.sevenDay"),
              thirtyDay: t("home.range.thirtyDay"),
              all: t("home.range.all")
            }}
          />
        }
      />

      {/* SCALE ROW (12-grid) */}
      <div className="grid grid-cols-12 gap-5">
        <ScaleCard className="col-span-6 lg:col-span-3" label={t("home.scale.events")} value={formatFullNumber(summary.eventCount)} />
        <ScaleCard className="col-span-6 lg:col-span-3" label={t("home.scale.projects")} value={formatFullNumber(summary.projectCount)} />
        <ScaleCard className="col-span-6 lg:col-span-3" label={t("home.scale.devices")} value={formatFullNumber(summary.deviceCount)} />
        <ScaleCard
          className="col-span-6 lg:col-span-3"
          label={t("home.scale.lastEvent")}
          value={<ClientRelativeTime iso={summary.lastEventAt} initialText={formatRelativeTime(summary.lastEventAt, tRelative, tz)} tz={tz} />}
          valueClass="text-base"
        />
      </div>

      {/* HERO ROW — async because sparkline data is fetched per range */}
      <Suspense fallback={<HeroRowSkeleton />}>
        <HeroSection
          tenantId={tenantId}
          range={range}
          summary={summary}
          rangeLabel={rangeLabel}
          tz={tz}
          labels={{
            computeRange: t("home.hero.computeRange", { label: rangeLabel }),
            computeHint: t("home.hero.computeHint"),
            costRange: t("home.hero.costRange", { label: rangeLabel }),
            costHint: t("home.hero.costHint"),
            cacheHitRate: t("home.kpi.cacheHitRate"),
            cacheReused: t("home.kpi.cacheReused", { tokens: formatFullNumber(summary.cachedInputTokens) }),
            wowSuffix: t("home.hero.wowSuffix"),
            wowFlat: t("home.hero.wowFlat"),
            wowNoBaseline: t("home.hero.wowNoBaseline")
          }}
        />
      </Suspense>

      {/* SUBSCRIPTION ROW */}
      <Suspense fallback={<SubscriptionCardSkeleton />}>
        <SubscriptionSection tenantId={tenantId} />
      </Suspense>

      {/* KPI ROW — same column rhythm as Scale row */}
      <div className="grid grid-cols-12 gap-5">
        <div className="col-span-6 lg:col-span-3" title={t("home.kpi.inputHint")}>
          <Widget icon={<MdInput className="h-7 w-7" />} title={t("home.kpi.inputTokens")} subtitle={formatTokens(summary.inputTokens)} />
        </div>
        <div className="col-span-6 lg:col-span-3" title={t("home.kpi.cacheWriteHint")}>
          <Widget icon={<MdSave className="h-7 w-7" />} title={t("home.kpi.cacheWrite")} subtitle={formatTokens(summary.cacheWriteTokens)} />
        </div>
        <div className="col-span-6 lg:col-span-3" title={t("home.kpi.cacheReuseHint")}>
          <Widget icon={<MdCached className="h-7 w-7" />} title={t("home.kpi.cacheReuse")} subtitle={formatTokens(summary.cachedInputTokens)} />
        </div>
        <div className="col-span-6 lg:col-span-3" title={t("home.kpi.outputHint", { reasoning: formatTokens(summary.reasoningOutputTokens) })}>
          <Widget icon={<MdOutput className="h-7 w-7" />} title={t("home.kpi.outputTokens")} subtitle={formatTokens(summary.outputTokens)} />
        </div>
      </div>

      <Suspense fallback={<ChartCardSkeleton heightClass="h-72" />}>
        <DailyUsageSection tenantId={tenantId} range={range} tz={tz} />
      </Suspense>

      <Suspense fallback={<DualChartSkeleton />}>
        <DailyCostAndSourceSection tenantId={tenantId} range={range} tz={tz} />
      </Suspense>

      <ProjectsAndDevicesSection
        projects={gitFilter === "gitOnly" ? overview.projectsGitOnly : overview.projectsAll}
        devices={overview.devices}
        gitFilter={gitFilter}
        searchParams={params}
        summaryBillable={summary.billableTokens}
        tz={tz}
        t={t}
      />

      <Suspense fallback={<SourcesGridSkeleton />}>
        <SourcesGridSection tenantId={tenantId} range={range} sources={overview.sources} summaryBillable={summary.billableTokens} tz={tz} />
      </Suspense>

      <ModelsBreakdownSection models={overview.models} summaryBillable={summary.billableTokens} t={t} />

      <Card extra="p-6">
        <div className="mb-4 flex items-center gap-2">
          <MdInsights className="h-5 w-5 text-brand-500" />
          <h3 className="text-lg font-bold text-navy-700 dark:text-white">{t("home.dataQuality.title")}</h3>
        </div>
        <div className="grid grid-cols-12 gap-4">
          <QualityMetric
            className="col-span-12 sm:col-span-6 lg:col-span-3 xl:col-span-2"
            label={t("home.dataQuality.unknownProject")}
            value={formatTokens(summary.unknownProjectBillable)}
            helper={formatPercent(summary.unknownProjectBillable, summary.billableTokens)}
            healthRatio={summary.unknownProjectBillable / Math.max(1, summary.billableTokens)}
          />
          <QualityMetric
            className="col-span-12 sm:col-span-6 lg:col-span-3 xl:col-span-2"
            label={t("home.dataQuality.unknownModel")}
            value={formatTokens(summary.unknownModelBillable)}
            helper={formatPercent(summary.unknownModelBillable, summary.billableTokens)}
            healthRatio={summary.unknownModelBillable / Math.max(1, summary.billableTokens)}
          />
          <QualityMetric
            className="col-span-12 sm:col-span-6 lg:col-span-3 xl:col-span-2"
            label={t("home.dataQuality.unpriced")}
            value={formatTokens(summary.unpricedTokens)}
            helper={t("home.dataQuality.unpricedHelper")}
            healthRatio={summary.unpricedTokens / Math.max(1, summary.totalTokens)}
          />
          <QualityMetric
            className="col-span-12 sm:col-span-6 lg:col-span-3 xl:col-span-2"
            label={t("home.dataQuality.fallback")}
            value={formatFullNumber(summary.fallbackEvents)}
            helper={t("home.dataQuality.fallbackHelper")}
            healthRatio={summary.fallbackEvents / Math.max(1, summary.eventCount)}
          />
          <QualityMetric
            className="col-span-12 sm:col-span-6 lg:col-span-6 xl:col-span-2"
            label={t("home.dataQuality.reasoningTokens")}
            value={formatTokens(summary.reasoningOutputTokens)}
            helper={t("home.dataQuality.reasoningHelper", { percent: formatPercent(summary.reasoningOutputTokens, summary.outputTokens) })}
          />
          <QualityMetric
            className="col-span-12 sm:col-span-6 lg:col-span-6 xl:col-span-2"
            label={t("home.dataQuality.lastEvent")}
            value={formatDateTimeSeconds(summary.lastEventAt, tz)}
            helper={t("home.dataQuality.lastEventHelper")}
            valueClass="text-base"
          />
        </div>
      </Card>
    </div>
  );
}

// ---- Streamed sections ---------------------------------------------------

async function SubscriptionSection({ tenantId }: { tenantId: string }) {
  const equivalentMonthly = await getSubscriptionEquivalentMonthly(tenantId);
  return <SubscriptionCard userId={tenantId} equivalentMonthly={equivalentMonthly} />;
}

async function HeroSection({
  tenantId,
  range,
  summary,
  labels,
  tz
}: {
  tenantId: string;
  range: RangeOption;
  summary: SummaryShape;
  rangeLabel: string;
  tz: string;
  labels: {
    computeRange: string;
    computeHint: string;
    costRange: string;
    costHint: string;
    cacheHitRate: string;
    cacheReused: string;
    wowSuffix: string;
    wowFlat: string;
    wowNoBaseline: string;
  };
}) {
  // Sparklines reuse the single-pass homepage daily bundle (cached, deduped across Suspense).
  const [{ dailySummary, dailyCost }, budgetStatuses, t] = await Promise.all([
    getHomepageDailyBundle(tenantId, range, tz),
    getBudgetStatuses(tenantId),
    getTranslations()
  ]);
  const computeSpark = dailySummary.map((d) => d.billableTokens);
  const costSpark = dailyCost.map((d) => d.cost);
  const cacheSpark = dailySummary.map((d) => (d.inputTokens > 0 ? Math.min(100, (d.cachedInputTokens / d.inputTokens) * 100) : 0));

  const userBudget = budgetStatuses.find((b) => b.scopeType === "user" && b.enabled) ?? null;
  const costBudget = userBudget
    ? {
        level: userBudget.level,
        badgeText: t(`budgets.level.${userBudget.level}`),
        summaryText: t("home.hero.budgetSummary", {
          spent: formatUsd(userBudget.spentUsd),
          cap: formatUsd(userBudget.monthlyCapUsd),
          percent: Math.round(userBudget.ratio * 100)
        })
      }
    : null;

  const computeWow = summary.priorCompute != null ? formatWowDelta(summary.billableTokens, summary.priorCompute) : null;
  const costWow = summary.priorCost != null ? formatWowDelta(summary.totalCost, summary.priorCost) : null;
  const showWow = range !== "all";

  return (
    <div className="grid grid-cols-12 gap-5">
      <HeroCard
        className="col-span-12 lg:col-span-4"
        icon={<MdBolt className="h-7 w-7" />}
        label={labels.computeRange}
        hint={labels.computeHint}
        value={summary.billableTokens}
        valueKind="tokens"
        spark={computeSpark}
        sparkColor="#4318FF"
        delta={computeWow}
        showWow={showWow}
        wowSuffix={labels.wowSuffix}
        wowFlat={labels.wowFlat}
        wowNoBaseline={labels.wowNoBaseline}
        budget={costBudget}
      />
      <HeroCard
        className="col-span-12 lg:col-span-4"
        icon={<MdPaid className="h-7 w-7" />}
        label={labels.costRange}
        hint={labels.costHint}
        value={summary.totalCost}
        valueKind="usd"
        spark={costSpark}
        sparkColor="#FFB547"
        delta={costWow}
        showWow={showWow}
        wowSuffix={labels.wowSuffix}
        wowFlat={labels.wowFlat}
        wowNoBaseline={labels.wowNoBaseline}
        budget={costBudget}
      />
      <HeroCard
        className="col-span-12 lg:col-span-4"
        icon={<MdSpeed className="h-7 w-7" />}
        label={labels.cacheHitRate}
        hint={labels.cacheReused}
        value={summary.cacheHitRate * 100}
        valueKind="percent"
        spark={cacheSpark}
        sparkColor="#01B574"
        delta={null}
        showWow={false}
        wowSuffix={labels.wowSuffix}
        wowFlat={labels.wowFlat}
        wowNoBaseline={labels.wowNoBaseline}
        budget={costBudget}
      />
    </div>
  );
}

async function DailyUsageSection({ tenantId, range, tz }: { tenantId: string; range: RangeOption; tz: string }) {
  const [t, { dailySummary: daily }] = await Promise.all([getTranslations(), getHomepageDailyBundle(tenantId, range, tz)]);
  return (
    <Card extra="p-6">
      <div className="mb-4">
        <h3 className="text-lg font-bold text-navy-700 dark:text-white">{t("home.daily.title")}</h3>
        <p className="text-xs text-gray-600 dark:text-gray-400">{t("home.daily.subtitle", { days: daily.length, tz })}</p>
        {range === "all" ? (
          <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{t("home.daily.allRangeNote", { days: daily.length })}</p>
        ) : null}
      </div>
      <div className="h-72">
        <DailyUsageChart data={daily} />
      </div>
    </Card>
  );
}

async function DailyCostAndSourceSection({ tenantId, range, tz }: { tenantId: string; range: RangeOption; tz: string }) {
  const [t, { dailyCost, dailyBySource: dailySource }] = await Promise.all([
    getTranslations(),
    getHomepageDailyBundle(tenantId, range, tz)
  ]);
  return (
    <div className="grid grid-cols-12 gap-5">
      <Card extra="col-span-12 lg:col-span-6 p-6">
        <div className="mb-3">
          <h3 className="text-lg font-bold text-navy-700 dark:text-white">{t("home.dailyCost.title")}</h3>
          <p className="text-xs text-gray-600 dark:text-gray-400">{t("home.dailyCost.subtitle", { days: dailyCost.length, tz })}</p>
        </div>
        <div className="h-60">
          <DailyCostChart data={dailyCost} />
        </div>
      </Card>
      <Card extra="col-span-12 lg:col-span-6 p-6">
        <div className="mb-3">
          <h3 className="text-lg font-bold text-navy-700 dark:text-white">{t("home.dailySource.title")}</h3>
          <p className="text-xs text-gray-600 dark:text-gray-400">{t("home.dailySource.subtitle", { days: dailySource.dates.length, tz })}</p>
        </div>
        <div className="h-60">
          <DailySourceChart dates={dailySource.dates} series={dailySource.series} />
        </div>
      </Card>
    </div>
  );
}

function ProjectsAndDevicesSection({
  projects,
  devices,
  gitFilter,
  searchParams,
  summaryBillable,
  tz,
  t
}: {
  projects: ProjectRow[];
  devices: DeviceRow[];
  gitFilter: ProjectFilter;
  searchParams: Record<string, string | string[] | undefined>;
  summaryBillable: number;
  tz: string;
  t: Awaited<ReturnType<typeof getTranslations>>;
}) {
  const tRelative = t as (key: string, values?: Record<string, string | number>) => string;
  // Seed the client status badges with a single server-side "now" so the
  // initial render is consistent; each badge then keeps itself fresh on the
  // client (see ClientStatusBadge).
  const nowMs = Date.now();
  return (
    <div className="grid grid-cols-12 gap-5">
      <Card extra="col-span-12 xl:col-span-8 p-6">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-lg font-bold text-navy-700 dark:text-white">{t("home.projectRanking.title")}</h3>
          <GitFilterToggle
            current={gitFilter}
            searchParams={searchParams}
            labels={{ all: t("home.filter.all"), gitOnly: t("home.filter.gitOnly") }}
          />
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-gray-500">
              <tr>
                <th className="pb-3">{t("home.projectRanking.col.project")}</th>
                <th className="pb-3 pr-4 text-right">{t("home.projectRanking.col.compute")}</th>
                <th className="pb-3 pr-4 text-right">{t("home.projectRanking.col.total")}</th>
                <th className="pb-3 pr-4 text-right">{t("home.projectRanking.col.cost")}</th>
                <th className="pb-3 pr-4 text-right">{t("home.projectRanking.col.share")}</th>
                <th className="pb-3 pr-4 text-right">{t("home.projectRanking.col.events")}</th>
                <th className="pb-3 pr-4 text-right">{t("home.projectRanking.col.lastActive")}</th>
              </tr>
            </thead>
            <tbody>
              {projects.map((project) => (
                <tr key={project.projectId ?? project.name} className="border-t border-gray-200 text-navy-700 transition-colors hover:bg-brand-500/5 dark:border-white/10 dark:text-white dark:hover:bg-white/5">
                  <td className="py-2.5 pr-4">
                    <div className="flex items-center gap-1.5">
                      <ProjectIcon repoKey={project.repoKey} workspacePath={project.workspacePath} folderTitle={t("project.localFolderTooltip")} />
                      {project.projectId ? (
                        <Link className="font-medium hover:underline" href={`/projects/${project.projectId}`} prefetch={false}>
                          {project.name}
                        </Link>
                      ) : (
                        <span className="font-medium">{project.name}</span>
                      )}
                    </div>
                  </td>
                  <td className="pr-4 text-right" title={`${formatFullNumber(project.billableTokens)} compute tokens`}>{formatTokens(project.billableTokens)}</td>
                  <td className="pr-4 text-right text-gray-500" title={`${formatFullNumber(project.totalTokens)} total tokens`}>{formatTokens(project.totalTokens)}</td>
                  <td className="pr-4 text-right font-medium">{project.cost > 0 ? formatUsd(project.cost) : "—"}</td>
                  <td className="pr-4 text-right">
                    <ShareBar value={project.billableTokens} total={summaryBillable} />
                  </td>
                  <td className="pr-4 text-right">{formatFullNumber(project.events)}</td>
                  <td className="whitespace-nowrap text-right text-gray-500">
                    <ClientRelativeTime iso={project.lastActiveAt} initialText={formatRelativeTime(project.lastActiveAt, tRelative, tz)} tz={tz} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card extra="col-span-12 xl:col-span-4 p-6">
        <div className="mb-4 flex items-center gap-2">
          <MdDevices className="h-5 w-5 text-brand-500" />
          <h3 className="text-lg font-bold text-navy-700 dark:text-white">{t("home.connectedClients.title")}</h3>
        </div>
        {/* Compact stacked list instead of a 6-column table — the card sits in
            a narrow xl:col-span-4 slot where a wide table would force an
            internal horizontal scrollbar. Each row stays self-contained:
            platform icon + name + status on the top line, metrics + last
            seen on the bottom line. */}
        <ul className="divide-y divide-gray-200 dark:divide-white/10">
          {devices.map((device) => (
            <li key={device.deviceId} className="group">
              <Link
                href={`/devices/${device.deviceId}`}
                prefetch={false}
                className="-mx-2 flex items-start gap-3 rounded-xl px-2 py-3 transition hover:bg-brand-500/5 dark:hover:bg-white/5"
              >
                <span className="mt-0.5 inline-flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full bg-gray-100 dark:bg-white/5">
                  <PlatformIcon platform={device.platform} className="h-4 w-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-medium text-navy-700 dark:text-white">{device.name}</span>
                    <ClientStatusBadge lastSeenAt={device.lastSeenAt} initialNowMs={nowMs} />
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-gray-500">
                    <span title={`${formatFullNumber(device.billableTokens)} ${t("home.connectedClients.col.tokens")}`}>{formatTokens(device.billableTokens)}</span>
                    <span className="text-gray-300 dark:text-gray-600">·</span>
                    <span title={`${formatFullNumber(device.totalTokens)} ${t("home.connectedClients.col.total")}`}>{formatTokens(device.totalTokens)}</span>
                    {device.cost > 0 ? (
                      <>
                        <span className="text-gray-300 dark:text-gray-600">·</span>
                        <span className="font-medium text-gray-700 dark:text-gray-300">{formatUsd(device.cost)}</span>
                      </>
                    ) : null}
                    <ClientRelativeTime
                      iso={device.lastSeenAt}
                      initialText={formatRelativeTime(device.lastSeenAt, tRelative, tz)}
                      tz={tz}
                      className="ml-auto whitespace-nowrap text-gray-500"
                    />
                  </div>
                </div>
              </Link>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}

async function SourcesGridSection({
  tenantId,
  range,
  sources,
  summaryBillable,
  tz
}: {
  tenantId: string;
  range: RangeOption;
  sources: SourceRow[];
  summaryBillable: number;
  tz: string;
}) {
  if (sources.length === 0) return null;
  const [t, { dailyBySource }] = await Promise.all([
    getTranslations(),
    getHomepageDailyBundle(tenantId, range, tz)
  ]);
  return (
    <Card extra="p-6">
      <h3 className="mb-4 text-lg font-bold text-navy-700 dark:text-white">{t("home.breakdown.sources")}</h3>
      <SourceCardGrid
        rows={sources}
        billableTotal={summaryBillable}
        series={dailyBySource.series}
        labels={{
          compute: t("home.breakdown.col.compute"),
          cost: t("home.breakdown.col.cost"),
          events: t("home.breakdown.col.events")
        }}
      />
    </Card>
  );
}

function ModelsBreakdownSection({
  models,
  summaryBillable,
  t
}: {
  models: ModelRow[];
  summaryBillable: number;
  t: Awaited<ReturnType<typeof getTranslations>>;
}) {
  return (
    <Card extra="p-6">
      <h3 className="mb-4 text-lg font-bold text-navy-700 dark:text-white">{t("home.breakdown.models")}</h3>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="text-gray-500">
            <tr>
              <th className="pb-3">{t("home.breakdown.col.name")}</th>
              <th className="pb-3 pr-4 text-right">{t("home.breakdown.col.compute")}</th>
              <th className="pb-3 pr-4 text-right">{t("home.breakdown.col.total")}</th>
              <th className="pb-3 pr-4 text-right">{t("home.breakdown.col.cost")}</th>
              <th className="pb-3 pr-4 text-right">{t("home.breakdown.col.share")}</th>
              <th className="pb-3 pr-4 text-right">{t("home.breakdown.col.events")}</th>
            </tr>
          </thead>
          <tbody>
            {models.map((row) => {
              const display = row.name === "unknown" ? t("home.unknownModel") : row.name;
              return (
                <tr key={row.name} className="border-t border-gray-200 text-navy-700 transition-colors hover:bg-brand-500/5 dark:border-white/10 dark:text-white dark:hover:bg-white/5">
                  <td className="py-2.5 pr-4">
                    <div className="flex items-center gap-2">
                      <span className="inline-block h-2 w-2 rounded-full" style={{ background: colorForModel(row.name) }} />
                      <ModelLink model={row.name === "unknown" ? null : row.name} fallback={display} className="font-medium" />
                    </div>
                  </td>
                  <td className="pr-4 text-right" title={`${formatFullNumber(row.billableTokens)} compute tokens`}>{formatTokens(row.billableTokens)}</td>
                  <td className="pr-4 text-right text-gray-500" title={`${formatFullNumber(row.totalTokens)} total tokens`}>{formatTokens(row.totalTokens)}</td>
                  <td className="pr-4 text-right font-medium">{row.cost > 0 ? formatUsd(row.cost) : "—"}</td>
                  <td className="pr-4 text-right">
                    <ShareBar value={row.billableTokens} total={summaryBillable} colorHex={colorForModel(row.name)} />
                  </td>
                  <td className="pr-4 text-right">{formatFullNumber(row.events)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

// Subtle visual cue: each model family gets a colored dot so the eye can
// group them when scanning the table.
function colorForModel(model: string): string {
  const m = model.toLowerCase();
  if (m.startsWith("claude")) return "#7C3AED";
  if (m.startsWith("gpt")) return "#0EA5E9";
  if (m.startsWith("gemini")) return "#EF4444";
  if (m.startsWith("mimo")) return "#F59E0B";
  if (m.startsWith("minimax")) return "#10B981";
  return "#A3AED0";
}

// ---- Skeletons -----------------------------------------------------------

function ChartCardSkeleton({ heightClass = "h-72" }: { heightClass?: string }) {
  return (
    <Card extra="p-6">
      <div className="mb-4 h-5 w-40 rounded bg-gray-100 dark:bg-white/10" />
      <div className={`${heightClass} animate-pulse rounded-xl bg-gray-100 dark:bg-white/5`} />
    </Card>
  );
}

function DualChartSkeleton() {
  return (
    <div className="grid grid-cols-12 gap-5">
      <div className="col-span-12 lg:col-span-6"><ChartCardSkeleton heightClass="h-60" /></div>
      <div className="col-span-12 lg:col-span-6"><ChartCardSkeleton heightClass="h-60" /></div>
    </div>
  );
}

function SourcesGridSkeleton() {
  return (
    <Card extra="p-6">
      <div className="mb-4 h-5 w-24 rounded bg-gray-100 dark:bg-white/10" />
      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="h-44 animate-pulse rounded-2xl border border-gray-200 bg-gray-50 dark:border-white/10 dark:bg-white/5" />
        ))}
      </div>
    </Card>
  );
}

function SubscriptionCardSkeleton() {
  return (
    <div className="flex h-[58px] items-center justify-between gap-3 rounded-[20px] border border-gray-200 bg-white px-5 dark:border-white/10 dark:bg-navy-800">
      <div className="flex items-center gap-2.5">
        <div className="h-8 w-8 animate-pulse rounded-full bg-gray-100 dark:bg-white/10" />
        <div className="h-4 w-20 animate-pulse rounded bg-gray-100 dark:bg-white/10" />
      </div>
      <div className="flex items-center gap-2">
        <div className="h-6 w-20 animate-pulse rounded-full bg-gray-100 dark:bg-white/10" />
        <div className="h-6 w-20 animate-pulse rounded-full bg-gray-100 dark:bg-white/10" />
      </div>
      <div className="h-4 w-16 animate-pulse rounded bg-gray-100 dark:bg-white/10" />
    </div>
  );
}

function HeroRowSkeleton() {
  return (
    <div className="grid grid-cols-12 gap-5">
      {Array.from({ length: 3 }).map((_, i) => (
        <div key={i} className="col-span-12 lg:col-span-4 h-44 animate-pulse rounded-2xl border border-gray-200 bg-gray-50 dark:border-white/10 dark:bg-white/5" />
      ))}
    </div>
  );
}

// ---- Presentational ------------------------------------------------------

function ScaleCard({ className = "", label, value, valueClass = "text-xl" }: { className?: string; label: string; value: React.ReactNode; valueClass?: string }) {
  return (
    <div className={`${className} rounded-2xl border border-gray-200 bg-white px-4 py-3 ${HOVER_LIFT} dark:border-white/10 dark:bg-navy-800`}>
      <div className="text-xs font-medium text-gray-500">{label}</div>
      <div className={`mt-1 truncate font-bold text-navy-700 dark:text-white ${valueClass}`}>{value}</div>
    </div>
  );
}

function HeroCard({
  className = "",
  icon,
  label,
  value,
  valueKind,
  hint,
  delta,
  spark,
  sparkColor,
  showWow,
  wowSuffix,
  wowFlat,
  wowNoBaseline,
  budget
}: {
  className?: string;
  icon: React.ReactNode;
  label: string;
  value: number;
  valueKind: "tokens" | "usd" | "percent";
  hint: string;
  delta: { text: string; direction: "up" | "down" | "flat" } | null;
  spark: number[];
  sparkColor: string;
  showWow: boolean;
  wowSuffix: string;
  wowFlat: string;
  wowNoBaseline: string;
  budget?: { level: BudgetLevel; summaryText: string; badgeText: string } | null;
}) {
  const budgetBorderClass =
    budget?.level === "over"
      ? "border-2 border-red-600 ring-2 ring-red-500/20 dark:border-red-500"
      : budget?.level === "crit"
        ? "border-2 border-red-400 dark:border-red-500/70"
        : budget?.level === "warn"
          ? "border-2 border-amber-400 dark:border-amber-500/70"
          : "";
  const budgetBadgeClass =
    budget?.level === "over"
      ? "bg-rose-100 text-rose-800 dark:bg-rose-500/25 dark:text-rose-200"
      : budget?.level === "crit"
        ? "bg-red-100 text-red-700 dark:bg-red-500/25 dark:text-red-200"
        : budget?.level === "warn"
          ? "bg-amber-100 text-amber-800 dark:bg-amber-500/25 dark:text-amber-200"
          : "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300";

  return (
    <div className={className}>
      <Card extra={`p-6 ${HOVER_LIFT} ${budgetBorderClass}`}>
        <div className="flex items-start gap-3">
          <span className="rounded-full bg-brand-500/10 p-2 text-brand-500">{icon}</span>
          <div className="flex-1 min-w-0">
            <div className="flex items-center justify-between gap-2">
              <div className="truncate text-xs font-medium text-gray-500">{label}</div>
              {budget ? (
                <Link
                  href="/budgets"
                  className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ${budgetBadgeClass}`}
                >
                  {budget.badgeText}
                </Link>
              ) : null}
            </div>
            <div className="mt-1 truncate font-display text-4xl font-bold tracking-tight text-navy-700 dark:text-white">
              <AnimatedNumber value={value} kind={valueKind} />
            </div>
            {showWow ? (
              <div className="mt-1.5 flex items-center gap-1.5 text-xs">
                <WowBadge delta={delta} flat={wowFlat} noBaseline={wowNoBaseline} />
                <span className="text-gray-500">{wowSuffix}</span>
              </div>
            ) : null}
            <div className="mt-1 truncate text-xs text-gray-500">{hint}</div>
            {budget ? (
              <div className="mt-1 truncate text-xs font-medium text-navy-700 dark:text-gray-200">
                {budget.summaryText}
              </div>
            ) : null}
          </div>
        </div>
        {spark.length > 0 ? (
          <div className="-mx-2 -mb-4 mt-3">
            <Sparkline data={spark} color={sparkColor} height={44} />
          </div>
        ) : null}
      </Card>
    </div>
  );
}

function WowBadge({
  delta,
  flat,
  noBaseline
}: {
  delta: { text: string; direction: "up" | "down" | "flat" } | null;
  flat: string;
  noBaseline: string;
}) {
  if (!delta) {
    return <span className="inline-flex items-center gap-0.5 rounded-full bg-gray-100 px-2 py-0.5 font-medium text-gray-500 dark:bg-white/10">{noBaseline}</span>;
  }
  if (delta.direction === "flat") {
    return (
      <span className="inline-flex items-center gap-0.5 rounded-full bg-gray-100 px-2 py-0.5 font-medium text-gray-600 dark:bg-white/10 dark:text-gray-300">
        <MdRemove className="h-3 w-3" />
        {flat}
      </span>
    );
  }
  if (delta.direction === "up") {
    return (
      <span className="inline-flex items-center gap-0.5 rounded-full bg-red-100 px-2 py-0.5 font-medium text-red-700 dark:bg-red-500/15 dark:text-red-300">
        <MdArrowUpward className="h-3 w-3" />
        {delta.text}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-0.5 rounded-full bg-green-100 px-2 py-0.5 font-medium text-green-700 dark:bg-green-500/15 dark:text-green-300">
      <MdArrowDownward className="h-3 w-3" />
      {delta.text}
    </span>
  );
}

function QualityMetric({
  className = "",
  label,
  value,
  helper,
  valueClass = "text-xl",
  healthRatio
}: {
  className?: string;
  label: string;
  value: string;
  helper: string;
  valueClass?: string;
  // 0..1 representing how concerning this metric's value is. > 30% = red,
  // 10–30% = amber, ≤ 10% = green; undefined leaves border neutral.
  healthRatio?: number;
}) {
  let border = "border-gray-200 dark:border-white/10";
  if (healthRatio != null) {
    if (healthRatio > 0.3) border = "border-red-200 dark:border-red-400/30";
    else if (healthRatio > 0.1) border = "border-amber-200 dark:border-amber-400/30";
    else if (healthRatio > 0) border = "border-emerald-200 dark:border-emerald-400/20";
  }
  return (
    <div className={`${className} rounded-2xl border ${border} bg-white p-4 dark:bg-navy-900/40`}>
      <div className="text-xs font-medium text-gray-500">{label}</div>
      <div className={`mt-1.5 truncate font-bold text-navy-700 dark:text-white ${valueClass}`}>{value}</div>
      <div className="mt-1 truncate text-xs text-gray-500" title={helper}>{helper}</div>
    </div>
  );
}
