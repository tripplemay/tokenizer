import { Suspense } from "react";
import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { MdComputer, MdInventory2, MdWarning } from "react-icons/md";
import Card from "@/components/card";
import { getDailyByDevice, getDeviceSummary } from "@/server/summaries";
import { requireSession } from "@/server/auth-session";
import { buildReturnPath } from "@/shared/url";
import { getUserTimezone } from "@/server/timezone";
import { getDashboardVersion } from "@/server/fresh-cache";
import type { RangeOption } from "@/server/summaries";
import { formatFullNumber, formatRelativeTime, formatTokens, formatUsd } from "@/shared/format";
import { deviceStatusBadge } from "@/shared/device-status";
import { AutoRefresh } from "../_components/auto-refresh";
import { ClientRelativeTime } from "../_components/client-relative-time";
import { deviceAgentUpdateStatus, INSTALL_COMMANDS } from "@/server/agent-version";
import { DailyDeviceCostChart } from "./daily-device-cost-chart";
import { AddDeviceSection } from "../_components/add-device-section";
import { CopyInstallCommand } from "../_components/copy-install-command";
import { AgentReleaseBadge } from "../_components/outdated-badge";
import { PageBanner } from "../_components/page-banner";
import { HarnessHealthBadge, type HarnessHealthLabels } from "../_components/harness-health-badge";

export const dynamic = "force-dynamic";

const DEVICES_PAGE_SIZE = 50;

function parseRange(raw: unknown): RangeOption {
  if (raw === "7d" || raw === "30d") return raw;
  return "all";
}

function parsePage(raw: unknown): number {
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (typeof candidate !== "string") return 1;
  const parsed = Number.parseInt(candidate, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

function buildDevicesHref(
  searchParams: Record<string, string | string[] | undefined>,
  overrides: { range?: RangeOption; page?: number }
): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(searchParams)) {
    if (key === "range" || key === "page" || value === undefined) continue;
    const v = Array.isArray(value) ? value[0] : value;
    if (v != null) params.set(key, v);
  }
  if (overrides.range && overrides.range !== "all") params.set("range", overrides.range);
  if (overrides.page && overrides.page > 1) params.set("page", String(overrides.page));
  const qs = params.toString();
  return qs ? `/devices?${qs}` : "/devices";
}

function DevicesRangeSelector({
  current,
  searchParams,
  labels
}: {
  current: RangeOption;
  searchParams: Record<string, string | string[] | undefined>;
  labels: { sevenDay: string; thirtyDay: string; all: string };
}) {
  const buildHref = (next: RangeOption): string => buildDevicesHref(searchParams, { range: next });
  const options: Array<{ value: RangeOption; label: string }> = [
    { value: "7d", label: labels.sevenDay },
    { value: "30d", label: labels.thirtyDay },
    { value: "all", label: labels.all }
  ];
  return (
    <div className="inline-flex items-center gap-0.5 rounded-full bg-gray-100 p-1 dark:bg-navy-800">
      {options.map((opt) => {
        const active = current === opt.value;
        return (
          <Link
            key={opt.value}
            href={buildHref(opt.value)}
            className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
              active
                ? "bg-white text-navy-700 shadow-sm dark:bg-navy-700 dark:text-white"
                : "text-gray-600 hover:text-navy-700 dark:text-gray-400 dark:hover:text-white"
            }`}
          >
            {opt.label}
          </Link>
        );
      })}
    </div>
  );
}

export default async function DevicesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  const range = parseRange(params.range);
  const page = parsePage(params.page);
  const session = await requireSession(buildReturnPath("/devices", params));
  const tenantId = session.user.id;
  const dashboardVersion = getDashboardVersion(tenantId);
  const [tz, t] = await Promise.all([getUserTimezone(tenantId), getTranslations()]);
  // Warm both Suspense queries in parallel before returning the shell.
  void getDailyByDevice(tenantId, range, tz);
  void getDeviceSummary(tenantId, range, tz);

  return (
    <div className="space-y-5">
      {/* Keep device status/metrics live without a manual reload (60s fallback + 15s version probe). */}
      <AutoRefresh
        intervalMs={60_000}
        versionUrl="/api/dashboard/version"
        initialVersion={dashboardVersion}
        versionPollMs={15_000}
      />
      <PageBanner
        title={t("devices.title")}
        subtitle={<p className="mt-1 text-sm text-gray-600 dark:text-gray-400">{t("devices.subtitle")}</p>}
        note={<p className="mt-0.5 text-xs text-gray-500">{t("timezone.note", { tz })}</p>}
        rightSlot={
          <div className="flex flex-wrap items-center gap-3">
            <AddDeviceSection />
            <DevicesRangeSelector
              current={range}
              searchParams={params}
              labels={{
                sevenDay: t("home.range.sevenDay"),
                thirtyDay: t("home.range.thirtyDay"),
                all: t("home.range.all")
              }}
            />
          </div>
        }
      />

      <Card extra="p-6">
        <h3 className="text-lg font-bold text-navy-700 dark:text-white">
          {t("devices.upgrade.title")}
        </h3>
        <p className="mt-1 mb-3 text-sm text-gray-500 dark:text-gray-400">
          {t("devices.upgrade.subtitle")}
        </p>
        <CopyInstallCommand commands={INSTALL_COMMANDS} variant="card" />
      </Card>

      <Suspense fallback={<ChartCardSkeleton heightClass="h-72" />}>
        <DailyByDeviceSection tenantId={tenantId} range={range} tz={tz} />
      </Suspense>

      <Suspense fallback={<DevicesTableSkeleton />}>
        <DevicesTableSection tenantId={tenantId} range={range} page={page} searchParams={params} tz={tz} />
      </Suspense>
    </div>
  );
}

async function DailyByDeviceSection({ tenantId, range, tz }: { tenantId: string; range: RangeOption; tz: string }) {
  const [t, dailyByDevice] = await Promise.all([getTranslations(), getDailyByDevice(tenantId, range, tz)]);
  return (
    <Card extra="p-6">
      <div className="mb-3">
        <h3 className="text-lg font-bold text-navy-700 dark:text-white">{t("devices.dailyByDevice.title")}</h3>
        <p className="text-xs text-gray-600 dark:text-gray-400">
          {t("devices.dailyByDevice.subtitle", { days: dailyByDevice.dates.length, tz })}
        </p>
        {range === "all" ? (
          <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
            {t("devices.dailyByDevice.allRangeNote", { days: dailyByDevice.dates.length })}
          </p>
        ) : null}
      </div>
      <div className="h-72">
        <DailyDeviceCostChart dates={dailyByDevice.dates} series={dailyByDevice.series} />
      </div>
    </Card>
  );
}

async function DevicesTableSection({
  tenantId,
  range,
  page,
  searchParams,
  tz
}: {
  tenantId: string;
  range: RangeOption;
  page: number;
  searchParams: Record<string, string | string[] | undefined>;
  tz: string;
}) {
  const [t, devices] = await Promise.all([getTranslations(), getDeviceSummary(tenantId, range, tz)]);
  const tRelative = t as (key: string, values?: Record<string, string | number>) => string;
  const totalDevices = devices.length;
  const totalPages = Math.max(1, Math.ceil(totalDevices / DEVICES_PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const visibleDevices = devices.slice(
    (currentPage - 1) * DEVICES_PAGE_SIZE,
    currentPage * DEVICES_PAGE_SIZE
  );
  const nowMs = Date.now();
  const harnessLabels: HarnessHealthLabels = {
    idle: t("devices.diag.harnessStatus.idle"),
    success: t("devices.diag.harnessStatus.success"),
    degraded: t("devices.diag.harnessStatus.degraded"),
    failed: t("devices.diag.harnessStatus.failed"),
    stale: t("devices.diag.harnessStatus.stale"),
    "not-reported": t("devices.diag.harnessStatus.notReported")
  };
  return (
    <Card extra="p-6">
      <div className="mb-4 flex items-center gap-2">
        <MdComputer className="h-5 w-5 text-brand-500" />
        <h3 className="text-lg font-bold text-navy-700 dark:text-white">{t("devices.count", { count: totalDevices })}</h3>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="text-gray-500">
            <tr>
              <th className="pb-3">{t("devices.col.name")}</th>
              <th className="pb-3">{t("devices.col.status")}</th>
              <th className="pb-3">{t("devices.col.platform")}</th>
              <th className="pb-3 pr-4 text-right">{t("devices.col.tokens")}</th>
              <th className="pb-3 pr-4 text-right">{t("devices.col.total")}</th>
              <th className="pb-3 pr-4 text-right">{t("devices.col.cost")}</th>
              <th className="pb-3 pr-4 text-right">{t("devices.col.cacheHit")}</th>
              <th className="pb-3 pr-4 text-right">{t("devices.col.events")}</th>
              <th className="pb-3 pr-4 text-right">{t("devices.col.diagnostics")}</th>
              <th className="pb-3 pr-4 text-right">{t("devices.col.lastSeen")}</th>
            </tr>
          </thead>
          <tbody>
            {visibleDevices.length === 0 ? (
              <tr className="border-t border-gray-200 dark:border-white/10">
                <td colSpan={10} className="py-8 text-center text-gray-500 dark:text-gray-400">
                  {t("devices.empty")}
                </td>
              </tr>
            ) : (
              visibleDevices.map((device) => {
                const { key, color } = deviceStatusBadge(device.lastSeenAt, nowMs);
                const agentStatus = deviceAgentUpdateStatus({
                  featureVersion: device.agentFeatureVersion,
                  releaseVersion: device.agentReleaseVersion
                });
                return (
                  <tr key={device.deviceId} className="border-t border-gray-200 text-navy-700 dark:border-white/10 dark:text-white">
                    <td className="py-2.5 pr-4">
                      <Link href={`/devices/${device.deviceId}`} className="font-medium hover:underline">
                        {device.name}
                      </Link>
                      {device.hostname && device.hostname !== device.name ? (
                        <div className="text-xs text-gray-500">{device.hostname}</div>
                      ) : null}
                    </td>
                    <td className="py-2.5 pr-4">
                      <span className="inline-flex flex-wrap items-center gap-1.5">
                        <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${color}`}>
                          {t(`clientStatus.${key}`)}
                        </span>
                        {agentStatus.kind !== "latest" && (
                          <AgentReleaseBadge status={agentStatus} />
                        )}
                      </span>
                    </td>
                    <td className="py-2.5 pr-4 text-gray-600 dark:text-gray-300">{device.platform ?? "—"}</td>
                    <td className="py-2.5 pr-4 text-right" title={`${formatFullNumber(device.billableTokens)} billable tokens`}>{formatTokens(device.billableTokens)}</td>
                    <td className="py-2.5 pr-4 text-right text-gray-500" title={`${formatFullNumber(device.totalTokens)} total tokens`}>{formatTokens(device.totalTokens)}</td>
                    <td className="py-2.5 pr-4 text-right font-medium">{device.cost > 0 ? formatUsd(device.cost) : "—"}</td>
                    <td className="py-2.5 pr-4 text-right text-gray-600 dark:text-gray-300">{(device.cacheHitRate * 100).toFixed(1)}%</td>
                    <td className="py-2.5 pr-4 text-right">{formatFullNumber(device.events)}</td>
                    <td className="py-2.5 pr-4 text-right">
                      <DiagnosticsBadges
                        device={device}
                        nowMs={nowMs}
                        harnessLabels={harnessLabels}
                        reportedNoData={t("devices.diag.notReported")}
                        queueLabel={t("devices.diag.queued")}
                        errorLabel={t("devices.diag.lastError")}
                      />
                    </td>
                    <td className="py-2.5 pr-4 text-right whitespace-nowrap text-gray-500">
                      <ClientRelativeTime iso={device.lastSeenAt} initialText={formatRelativeTime(device.lastSeenAt, tRelative, tz)} tz={tz} />
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      {totalPages > 1 ? (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-gray-200 pt-3 text-xs text-gray-500 dark:border-white/10 dark:text-gray-400">
          <span>
            {t("devices.paginationSummary", {
              page: currentPage,
              totalPages,
              total: totalDevices
            })}
          </span>
          <div className="flex items-center gap-2">
            {currentPage > 1 ? (
              <Link
                href={buildDevicesHref(searchParams, { range, page: currentPage - 1 })}
                className="rounded-lg border border-gray-200 px-3 py-1 font-medium text-navy-700 hover:bg-gray-50 dark:border-white/10 dark:text-white dark:hover:bg-white/5"
              >
                {t("devices.paginationPrev")}
              </Link>
            ) : null}
            {currentPage < totalPages ? (
              <Link
                href={buildDevicesHref(searchParams, { range, page: currentPage + 1 })}
                className="rounded-lg border border-gray-200 px-3 py-1 font-medium text-navy-700 hover:bg-gray-50 dark:border-white/10 dark:text-white dark:hover:bg-white/5"
              >
                {t("devices.paginationNext")}
              </Link>
            ) : null}
          </div>
        </div>
      ) : null}
    </Card>
  );
}

// ---- Skeletons -----------------------------------------------------------

function ChartCardSkeleton({ heightClass = "h-72" }: { heightClass?: string }) {
  return (
    <Card extra="p-6">
      <div className="mb-4 h-5 w-44 rounded bg-gray-100 dark:bg-white/10" />
      <div className={`${heightClass} animate-pulse rounded-xl bg-gray-100 dark:bg-white/5`} />
    </Card>
  );
}

function DevicesTableSkeleton() {
  return (
    <Card extra="p-6">
      <div className="mb-4 h-5 w-32 rounded bg-gray-100 dark:bg-white/10" />
      <div className="space-y-3">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="h-7 animate-pulse rounded bg-gray-100 dark:bg-white/5" />
        ))}
      </div>
    </Card>
  );
}

// ---- Diagnostics presentational helpers ----------------------------------

type DiagnosticsDevice = {
  agentVersion: string | null;
  agentReleaseVersion: string | null;
  queueDepth: number | null;
  lastError: string | null;
  lastSyncStatus: string | null;
  lastHarnessSyncAt: string | null;
  harnessSyncStatus: string | null;
};

function DiagnosticsBadges({
  device,
  nowMs,
  harnessLabels,
  reportedNoData,
  queueLabel,
  errorLabel
}: {
  device: DiagnosticsDevice;
  nowMs: number;
  harnessLabels: HarnessHealthLabels;
  reportedNoData: string;
  queueLabel: string;
  errorLabel: string;
}) {
  const nothing = device.agentVersion == null && device.agentReleaseVersion == null && device.queueDepth == null && device.lastError == null;
  return (
    <span className="inline-flex max-w-72 flex-wrap items-center justify-end gap-1.5">
      <HarnessHealthBadge
        status={device.harnessSyncStatus}
        attemptedAt={device.lastHarnessSyncAt}
        nowMs={nowMs}
        labels={harnessLabels}
      />
      {nothing ? <span className="text-xs text-gray-400">{reportedNoData}</span> : null}
      {device.lastError ? (
        <span className="inline-flex items-center gap-0.5 rounded-full bg-red-100 px-2 py-0.5 text-[11px] font-medium text-red-700 dark:bg-red-500/15 dark:text-red-300" title={`${errorLabel}: ${device.lastError}`}>
          <MdWarning className="h-3 w-3" />
          {errorLabel}
        </span>
      ) : null}
      {device.queueDepth != null && device.queueDepth > 0 ? (
        <span className="inline-flex items-center gap-0.5 rounded-full bg-yellow-100 px-2 py-0.5 text-[11px] font-medium text-yellow-700 dark:bg-yellow-500/15 dark:text-yellow-300" title={`${queueLabel}: ${device.queueDepth}`}>
          <MdInventory2 className="h-3 w-3" />
          {device.queueDepth}
        </span>
      ) : null}
      {device.agentVersion ? (
        <span className="rounded-full bg-gray-100 px-2 py-0.5 font-mono text-[10px] text-gray-600 dark:bg-white/10 dark:text-gray-300" title={`agent ${device.agentVersion}`}>{device.agentVersion.slice(0, 7)}</span>
      ) : null}
      {device.agentReleaseVersion ? (
        <span className="rounded-full bg-gray-100 px-2 py-0.5 font-mono text-[10px] text-gray-600 dark:bg-white/10 dark:text-gray-300" title={`Agent release v${device.agentReleaseVersion}`}>v{device.agentReleaseVersion}</span>
      ) : null}
    </span>
  );
}
