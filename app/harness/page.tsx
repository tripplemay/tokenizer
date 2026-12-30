import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { EvidenceList } from "./evidence-list";
import { safeHttpUrl } from "@/shared/url";
import { MdGavel, MdAccountTree, MdArrowForward, MdInsights, MdOpenInNew, MdWarning } from "react-icons/md";
import Card from "@/components/card";
import { prisma } from "@/server/db";
import { requireSession } from "@/server/auth-session";
import { getUserTimezone } from "@/server/timezone";
import { signingKeyReady } from "@/server/harness-sign";
import { formatRelativeTime } from "@/shared/format";
import { DEVICE_ONLINE_MS, HARNESS_REPORT_CLOCK_SKEW_MS } from "@/shared/device-status";
import { AutoRefresh } from "../_components/auto-refresh";
import { PendingGatesSync } from "../_components/pending-gates-badge";
import { GateActions } from "./gate-actions";
import ModeBadges from "./mode-badges";
import { HarnessHealthBadge, type HarnessHealthLabels } from "../_components/harness-health-badge";

export const dynamic = "force-dynamic";

const PHASES = ["new", "planning", "building", "verifying", "fixing", "reverifying", "done"];
const MAX_ACTIVE_HARNESS_PROJECTS = 100;
const MAX_HISTORICAL_HARNESS_PROJECTS = 50;
const MAX_HARNESS_GATES = 100;

/**
 * harness 编排面板：项目进度 + 待批闸门。
 *
 * ⚠️ 本页是**只读镜像**——真相源是各机器仓库里的 progress.json / features.json。
 * 唯一的写操作是给闸门签发决策（GateActions），而那只是签发，不是推进：
 * 机器要等 device agent 取走、验签、写回本机才真正跨闸门。
 */
export default async function HarnessPage() {
  const session = await requireSession("/harness");
  const t = await getTranslations("harness");
  const evidenceT = await getTranslations("harness.evidence");
  const evidenceDashboardLabel = t("dashboardLink");
  const evidenceLabels = {
    repoDoc: evidenceT("repoDoc"),
    path: evidenceT("path"),
    copy: evidenceT("copy"),
    copied: evidenceT("copied")
  };
  const tRelative = await getTranslations();
  const userId = session.user.id;
  const tz = await getUserTimezone(userId);

  const nowMs = Date.now();
  const freshCutoff = new Date(nowMs - DEVICE_ONLINE_MS);
  const skewCeiling = new Date(nowMs + HARNESS_REPORT_CLOCK_SKEW_MS);
  const historicalWhere = {
    userId,
    OR: [
      { reportedAt: null },
      { reportedAt: { lte: freshCutoff } },
      { reportedAt: { gt: skewCeiling } }
    ]
  };

  const [activeProjectsRaw, historicalProjectsRaw, historicalTotalCount, gatesRaw, pendingCount] = await Promise.all([
    prisma.harnessProject.findMany({
      where: {
        userId,
        reportedAt: { gt: freshCutoff, lte: skewCeiling }
      },
      select: {
        id: true,
        name: true,
        repoKey: true,
        dashboardUrl: true,
        headSha: true,
        reportedAt: true,
        batch: true,
        status: true,
        fixRounds: true,
        autonomyStatus: true,
        modes: true,
        completedCount: true,
        totalCount: true,
        lastHaltCondition: true,
        lastHaltDetail: true,
        device: {
          select: {
            id: true,
            name: true,
            harnessSync: {
              select: {
                attemptedAt: true,
                status: true
              }
            }
          }
        }
      },
      orderBy: [{ reportedAt: "desc" }],
      take: MAX_ACTIVE_HARNESS_PROJECTS + 1
    }),
    prisma.harnessProject.findMany({
      where: historicalWhere,
      select: {
        id: true,
        name: true,
        repoKey: true,
        reportedAt: true,
        batch: true,
        status: true,
        device: {
          select: {
            id: true,
            name: true
          }
        }
      },
      orderBy: [{ reportedAt: "desc" }],
      take: MAX_HISTORICAL_HARNESS_PROJECTS + 1
    }),
    prisma.harnessProject.count({ where: historicalWhere }),
    prisma.harnessGate.findMany({
      where: { userId, consumedAt: null },
      include: { harnessProject: { select: { name: true, repoKey: true } } },
      orderBy: [{ decisionAt: "asc" }, { raisedAt: "asc" }],
      take: MAX_HARNESS_GATES + 1
    }),
    prisma.harnessGate.count({
      where: { userId, consumedAt: null, decisionAction: null }
    })
  ]);

  const activeProjectsTruncated = activeProjectsRaw.length > MAX_ACTIVE_HARNESS_PROJECTS;
  const activeProjects = activeProjectsTruncated
    ? activeProjectsRaw.slice(0, MAX_ACTIVE_HARNESS_PROJECTS)
    : activeProjectsRaw;
  const historicalProjectsTruncated = historicalProjectsRaw.length > MAX_HISTORICAL_HARNESS_PROJECTS;
  const historicalProjects = historicalProjectsTruncated
    ? historicalProjectsRaw.slice(0, MAX_HISTORICAL_HARNESS_PROJECTS)
    : historicalProjectsRaw;
  const gatesTruncated = gatesRaw.length > MAX_HARNESS_GATES;
  const gates = gatesTruncated ? gatesRaw.slice(0, MAX_HARNESS_GATES) : gatesRaw;

  const canSign = signingKeyReady();
  const pending = gates.filter((g) => !g.decisionAction);
  const signed = gates.filter((g) => g.decisionAction);
  const harnessLabels: HarnessHealthLabels = {
    idle: t("syncHealth.status.idle"),
    success: t("syncHealth.status.success"),
    degraded: t("syncHealth.status.degraded"),
    failed: t("syncHealth.status.failed"),
    stale: t("syncHealth.status.stale"),
    "not-reported": t("syncHealth.status.notReported")
  };

  return (
    <div className="mt-3 flex flex-col gap-5">
      <AutoRefresh intervalMs={30000} />
      <PendingGatesSync count={pendingCount} />
      <p className="text-xs text-gray-500 dark:text-gray-400">{tRelative("timezone.note", { tz })}</p>

      {!canSign ? (
        <Card extra="!p-4 border border-amber-300 dark:border-amber-500/40">
          <div className="flex items-start gap-2 text-sm text-amber-700 dark:text-amber-300">
            <MdWarning className="mt-0.5 h-5 w-5 shrink-0" />
            <span>{t("signingKeyMissing")}</span>
          </div>
        </Card>
      ) : null}

      {/* ── 待批闸门 ── */}
      <section>
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <h2 className="flex items-center gap-2 text-sm font-bold uppercase tracking-wide text-gray-600 dark:text-white">
            <MdGavel className="h-5 w-5" /> {t("pendingGates")}
            {pendingCount > 0 ? (
              <span className="rounded-full bg-red-500 px-2 py-0.5 text-xs text-white">{pendingCount}</span>
            ) : null}
          </h2>
          <Link
            href="/harness/analytics"
            className="ml-auto inline-flex items-center gap-1.5 rounded-lg border border-gray-200 px-2.5 py-1 text-xs font-semibold text-navy-700 hover:border-brand-500 hover:text-brand-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 dark:border-white/10 dark:text-white"
          >
            <MdInsights className="h-4 w-4 text-brand-500" />
            {t("analyticsLink")}
          </Link>
        </div>

        {gates.length === 0 ? (
          <Card extra="!p-5">
            <p className="text-sm text-gray-600 dark:text-gray-300">{t("noGates")}</p>
          </Card>
        ) : (
          <div className="flex flex-col gap-3">
            {[...pending, ...signed].map((g) => (
              <Card key={g.id} extra="!p-5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-bold text-navy-700 dark:text-white">
                    {g.harnessProject.name}
                  </span>
                  <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-700 dark:bg-amber-500/15 dark:text-amber-300">
                    {t(`kind.${g.kind}`)}
                  </span>
                  <span className="rounded-full bg-gray-100 px-2 py-0.5 font-mono text-xs text-gray-600 dark:bg-white/10 dark:text-gray-300">
                    {g.batch}
                  </span>
                  {g.fromStatus ? (
                    <span className="font-mono text-xs text-gray-500 dark:text-gray-400">
                      {g.fromStatus} → {g.toStatus ?? "—"}
                    </span>
                  ) : null}
                  <span className="ml-auto text-xs text-gray-400">
                    {formatRelativeTime(g.raisedAt, tRelative, tz)} · {g.raisedBy}
                  </span>
                </div>

                <p className="mt-2 text-sm text-gray-700 dark:text-gray-200">{g.detail}</p>
                <p className="mt-1 font-mono text-xs text-gray-400">{g.gateId}</p>

                <EvidenceList evidence={g.evidence} labels={evidenceLabels} />

                {g.decisionAction ? (
                  <p className="mt-3 text-sm">
                    <span
                      className={`rounded-full px-2 py-0.5 text-xs ${
                        g.decisionAction === "approve"
                          ? "bg-green-100 text-green-700 dark:bg-green-500/15 dark:text-green-300"
                          : "bg-red-100 text-red-700 dark:bg-red-500/15 dark:text-red-300"
                      }`}
                    >
                      {t(g.decisionAction === "approve" ? "approved" : "rejected")}
                    </span>{" "}
                    <span className="text-gray-500 dark:text-gray-400">
                      {g.decisionBy} · {g.decisionAt ? formatRelativeTime(g.decisionAt, tRelative, tz) : ""}
                      {g.decisionNote ? ` · ${g.decisionNote}` : ""}
                    </span>
                    <br />
                    <span className="text-xs text-gray-400">
                      {g.relayedAt ? t("relayed") : t("awaitingRelay")}
                    </span>
                  </p>
                ) : (
                  <GateActions
                    id={g.id}
                    disabled={!canSign}
                    disabledReason={t("signingKeyMissing")}
                  />
                )}
              </Card>
            ))}
            {gatesTruncated ? (
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {t("gatesTruncated", { count: MAX_HARNESS_GATES })}
              </p>
            ) : null}
          </div>
        )}
      </section>

      {/* ── 项目进度 ── */}
      <section>
        <h2 className="mb-2 flex items-center gap-2 text-sm font-bold uppercase tracking-wide text-gray-600 dark:text-white">
          <MdAccountTree className="h-5 w-5" /> {t("projects")}
        </h2>

        {activeProjects.length === 0 && historicalTotalCount === 0 ? (
          <Card extra="!p-5">
            <p className="text-sm text-gray-600 dark:text-gray-300">{t("noProjects")}</p>
          </Card>
        ) : activeProjects.length === 0 ? (
          <Card extra="!p-5">
            <p className="text-sm text-gray-600 dark:text-gray-300">{t("noActiveProjects")}</p>
          </Card>
        ) : (
          <>
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {activeProjects.map((p) => {
              const pct = p.totalCount > 0 ? Math.round((p.completedCount / p.totalCount) * 100) : 0;
              const idx = PHASES.indexOf(p.status ?? "");
              return (
                <Card key={p.id} extra="h-full !p-5 transition duration-200 hover:-translate-y-0.5 hover:shadow-xl">
                    <div className="flex min-w-0 items-center gap-2">
                      <Link
                        href={`/harness/${encodeURIComponent(p.id)}`}
                        aria-label={t("openProject", { name: p.name })}
                        className="group inline-flex min-w-0 flex-1 items-center gap-1 font-bold text-navy-700 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 dark:text-white"
                      >
                        <span className="min-w-0 break-words">{p.name}</span>
                        <MdArrowForward className="h-4 w-4 shrink-0 text-gray-300 transition group-hover:translate-x-0.5 group-hover:text-brand-500 dark:text-gray-600" />
                      </Link>
                      {safeHttpUrl(p.dashboardUrl) ? (
                        <a
                          href={safeHttpUrl(p.dashboardUrl)!}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={evidenceDashboardLabel}
                          title={evidenceDashboardLabel}
                          className="shrink-0 rounded p-0.5 text-gray-400 hover:text-brand-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
                        >
                          <MdOpenInNew className="h-4 w-4" />
                        </a>
                      ) : null}
                      <span className="ml-auto max-w-32 truncate font-mono text-xs text-gray-400" title={p.headSha ?? undefined}>{p.headSha}</span>
                    </div>
                    <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-gray-400">
                      <Link href={`/devices/${encodeURIComponent(p.device.id)}`} className="min-w-0 break-words hover:text-brand-500 hover:underline">
                        {p.device.name}
                      </Link>
                      <span>·</span>
                      <span>{p.reportedAt ? formatRelativeTime(p.reportedAt, tRelative, tz) : "—"}</span>
                      <HarnessHealthBadge
                        status={p.device.harnessSync?.status ?? null}
                        attemptedAt={p.device.harnessSync?.attemptedAt ?? null}
                        nowMs={nowMs}
                        labels={harnessLabels}
                      />
                    </div>
                    <p className="mt-1 truncate font-mono text-[11px] text-gray-400" title={p.repoKey}>{p.repoKey}</p>

                    <div className="mt-2 flex flex-wrap gap-1.5 text-xs">
                      <span className="max-w-full break-all rounded-full bg-gray-100 px-2 py-0.5 font-mono text-gray-600 dark:bg-white/10 dark:text-gray-300">
                        {p.batch ?? "—"}
                      </span>
                      <span className="rounded-full bg-brand-50 px-2 py-0.5 text-brand-600 dark:bg-brand-500/15 dark:text-brand-300">
                        {p.status ?? "—"}
                      </span>
                      {p.fixRounds > 0 ? (
                        <span className="rounded-full bg-amber-100 px-2 py-0.5 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300">
                          {t("fixRoundsCompact", { count: p.fixRounds })}
                        </span>
                      ) : null}
                      {p.autonomyStatus ? (
                        <span className="max-w-full break-all rounded-full bg-gray-100 px-2 py-0.5 font-mono text-gray-600 dark:bg-white/10 dark:text-gray-300">
                          {t("autonomyStatusCompact", { status: p.autonomyStatus })}
                        </span>
                      ) : null}
                    </div>

                    <ModeBadges modes={p.modes} />

                    <div className="mt-3 flex flex-wrap gap-1">
                      {PHASES.map((s, i) => (
                        <span
                          key={s}
                          className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                            s === p.status
                              ? "bg-brand-500 text-white"
                              : i < idx
                                ? "bg-brand-50 text-brand-600 dark:bg-brand-500/15 dark:text-brand-300"
                                : "bg-gray-100 text-gray-400 dark:bg-white/5 dark:text-gray-500"
                          }`}
                        >
                          {s}
                        </span>
                      ))}
                    </div>

                    <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-gray-100 dark:bg-white/10">
                      <div className="h-full bg-brand-500" style={{ width: `${pct}%` }} />
                    </div>
                    <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                      {p.completedCount}/{p.totalCount} · {pct}%
                    </p>

                    {p.lastHaltCondition ? (
                      <p className="mt-2 break-words text-xs text-red-500">
                        {t("haltCompact", { condition: p.lastHaltCondition })}
                        {p.lastHaltDetail ? ` — ${p.lastHaltDetail}` : ""}
                      </p>
                    ) : null}
                </Card>
              );
            })}
            </div>
            {activeProjectsTruncated ? (
              <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                {t("activeProjectsTruncated", { count: MAX_ACTIVE_HARNESS_PROJECTS })}
              </p>
            ) : null}
          </>
        )}

        {historicalTotalCount > 0 ? (
          <details className="mt-4 border-y border-gray-200 py-3 dark:border-white/10">
            <summary className="cursor-pointer text-sm font-medium text-gray-600 marker:text-brand-500 dark:text-gray-300">
              {t("historicalProjects", { count: historicalTotalCount })}
            </summary>
            <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">{t("historicalProjectsHint")}</p>
            {historicalProjectsTruncated ? (
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                {t("historicalProjectsTruncated", {
                  shown: MAX_HISTORICAL_HARNESS_PROJECTS,
                  total: historicalTotalCount
                })}
              </p>
            ) : null}
            <div className="mt-3 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {historicalProjects.map((p) => (
                <Card key={p.id} extra="!p-4 border border-gray-200 dark:border-white/10">
                  <div className="flex min-w-0 items-center gap-2">
                    <Link
                      href={`/harness/${encodeURIComponent(p.id)}`}
                      aria-label={t("openProject", { name: p.name })}
                      className="group inline-flex min-w-0 flex-1 items-center gap-1 font-medium text-gray-700 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 dark:text-gray-200"
                    >
                      <span className="min-w-0 break-words">{p.name}</span>
                      <MdArrowForward className="h-4 w-4 shrink-0 text-gray-300 transition group-hover:translate-x-0.5 group-hover:text-brand-500 dark:text-gray-600" />
                    </Link>
                    <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-500 dark:bg-white/10 dark:text-gray-400">
                      {t("historicalSnapshot")}
                    </span>
                  </div>
                  <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                    <Link href={`/devices/${encodeURIComponent(p.device.id)}`} className="hover:text-brand-500 hover:underline">
                      {p.device.name}
                    </Link>
                    <span> · </span>
                    <span>{p.reportedAt ? formatRelativeTime(p.reportedAt, tRelative, tz) : "—"}</span>
                  </p>
                  <p className="mt-1 break-all font-mono text-[11px] text-gray-400">{p.repoKey}</p>
                  <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                    {p.batch ?? "—"} · {p.status ?? "—"}
                  </p>
                </Card>
              ))}
            </div>
          </details>
        ) : null}
      </section>
    </div>
  );
}
