import { MdBolt } from "react-icons/md";
import { getLocale, getTranslations } from "next-intl/server";
import Card from "@/components/card";
import { getQuotaLatest, type QuotaLatestProvider, type QuotaLatestWindow } from "@/server/quota";
import { getUserTimezone } from "@/server/timezone";
import { formatTokens, formatUsd } from "@/shared/format";
import {
  formatQuotaTimestamp,
  getQuotaFreshness,
  getQuotaRemaining,
  getQuotaWindowDuration,
  orderQuotaAccounts,
  summarizeProviderQuota,
  type ProviderQuotaSummary
} from "@/shared/quota-presentation";
import {
  formatEquivalentMonthlyUsd,
  type EquivalentConfidence,
  type ProviderEquivalentEstimate,
  type SubscriptionEquivalentSummary
} from "@/shared/subscription-equivalent";
import {
  SubscriptionCollapsible,
  type SubscriptionEquivalentTotalChip,
  type SubscriptionSummaryItem
} from "./subscription-collapsible";

export async function SubscriptionCard({
  userId,
  equivalentMonthly
}: {
  userId: string;
  equivalentMonthly?: SubscriptionEquivalentSummary | null;
}) {
  const t = await getTranslations();
  const locale = await getLocale();
  const tz = await getUserTimezone(userId);
  const latest = await getQuotaLatest(userId);
  const now = Date.now();
  const legacyCodex = latest.byProvider["codex-chatgpt"];
  const codexAccounts = orderQuotaAccounts(
    latest.accountsByProvider?.["codex-chatgpt"] ?? (legacyCodex ? [legacyCodex] : []),
    now
  );
  const legacyAntigravity = latest.byProvider["antigravity"];
  const antigravityAccounts = orderQuotaAccounts(
    latest.accountsByProvider?.["antigravity"] ?? (legacyAntigravity ? [legacyAntigravity] : []),
    now
  );
  const legacyGrok = latest.byProvider["grok-build"];
  const grokAccounts = orderQuotaAccounts(
    latest.accountsByProvider?.["grok-build"] ?? (legacyGrok ? [legacyGrok] : []),
    now
  );
  const legacyCursor = latest.byProvider["cursor"];
  const cursorAccounts = orderQuotaAccounts(
    latest.accountsByProvider?.["cursor"] ?? (legacyCursor ? [legacyCursor] : []),
    now
  );
  const legacyKimi = latest.byProvider["kimi-code"];
  const kimiAccounts = orderQuotaAccounts(
    latest.accountsByProvider?.["kimi-code"] ?? (legacyKimi ? [legacyKimi] : []),
    now
  );

  const cards: React.ReactNode[] = [];
  const summaries: SubscriptionSummaryItem[] = [];
  const equivByProvider = equivalentMonthly?.byProvider ?? {};
  if (codexAccounts.length > 0) {
    cards.push(
      <CodexSubscriptionCard
        key="codex-chatgpt"
        accounts={codexAccounts}
        equivalent={equivByProvider["codex-chatgpt"] ?? null}
        t={t}
        tz={tz}
        locale={locale}
        now={now}
      />
    );
    summaries.push(buildSummaryItem(summarizeProviderQuota("codex-chatgpt", codexAccounts, now), t, equivByProvider["codex-chatgpt"]));
  }
  if (antigravityAccounts.length > 0) {
    cards.push(
      <AntigravitySubscriptionCard
        key="antigravity"
        accounts={antigravityAccounts}
        equivalent={equivByProvider.antigravity ?? null}
        t={t}
        tz={tz}
        locale={locale}
        now={now}
      />
    );
    summaries.push(buildSummaryItem(summarizeProviderQuota("antigravity", antigravityAccounts, now), t, equivByProvider.antigravity));
  }
  if (grokAccounts.length > 0) {
    cards.push(
      <GrokSubscriptionCard
        key="grok-build"
        accounts={grokAccounts}
        equivalent={equivByProvider["grok-build"] ?? null}
        t={t}
        tz={tz}
        locale={locale}
        now={now}
      />
    );
    summaries.push(buildSummaryItem(summarizeProviderQuota("grok-build", grokAccounts, now), t, equivByProvider["grok-build"]));
  }
  if (cursorAccounts.length > 0) {
    cards.push(
      <CursorSubscriptionCard
        key="cursor"
        accounts={cursorAccounts}
        equivalent={equivByProvider.cursor ?? null}
        t={t}
        tz={tz}
        locale={locale}
        now={now}
      />
    );
    summaries.push(buildSummaryItem(summarizeProviderQuota("cursor", cursorAccounts, now), t, equivByProvider.cursor));
  }
  if (kimiAccounts.length > 0) {
    cards.push(
      <KimiSubscriptionCard
        key="kimi-code"
        accounts={kimiAccounts}
        equivalent={equivByProvider["kimi-code"] ?? null}
        t={t}
        tz={tz}
        locale={locale}
        now={now}
      />
    );
    summaries.push(buildSummaryItem(summarizeProviderQuota("kimi-code", kimiAccounts, now), t, equivByProvider["kimi-code"]));
  }

  if (cards.length === 0) {
    return <EmptyStateCard t={t} />;
  }

  const equivalentTotal = buildEquivalentTotalChip(equivalentMonthly, t);

  return (
    <SubscriptionCollapsible
      title={t("subscription.summary.title")}
      expandLabel={t("subscription.summary.expand")}
      collapseLabel={t("subscription.summary.collapse")}
      pendingRefreshLabel={t("subscription.codex.pendingRefresh")}
      summaries={summaries}
      equivalentTotal={equivalentTotal}
    >
      {cards.length === 1 ? cards[0] : <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">{cards}</div>}
    </SubscriptionCollapsible>
  );
}

type Translator = (key: string, values?: Record<string, string | number>) => string;
type SnapshotContext = { t: Translator; tz: string; locale: string; now: number };

function buildEquivalentTotalChip(
  equivalentMonthly: SubscriptionEquivalentSummary | null | undefined,
  t: Translator
): SubscriptionEquivalentTotalChip | null {
  const totalUsd = equivalentMonthly?.totals?.totalEquivalentMonthlyUsd;
  if (totalUsd == null || !Number.isFinite(totalUsd) || totalUsd <= 0) {
    return null;
  }
  const amount = formatEquivalentMonthlyUsd(totalUsd);
  return {
    label: t("subscription.equivalent.summaryTotalLabel"),
    value: equivalentMonthly!.totals.hasPartialEstimate
      ? t("subscription.equivalent.summaryTotalPartialValue", { amount })
      : t("subscription.equivalent.summaryTotalValue", { amount }),
    tooltip: t("subscription.equivalent.summaryTotalTooltip", {
      included: equivalentMonthly!.totals.includedProviderCount,
      total: equivalentMonthly!.totals.activeProviderCount
    })
  };
}

function buildSummaryItem(
  summary: ProviderQuotaSummary,
  t: Translator,
  equivalent?: ProviderEquivalentEstimate | null
): SubscriptionSummaryItem {
  const { buckets, ...base } = summary;
  const equivalentLabel =
    equivalent?.status === "ok" && equivalent.equivalentMonthlyUsd != null
      ? t("subscription.equivalent.pillValue", {
          amount: formatEquivalentMonthlyUsd(equivalent.equivalentMonthlyUsd)
        })
      : null;
  return {
    ...base,
    label: t(`subscription.summary.providers.${base.provider}`),
    ...(equivalentLabel ? { equivalentLabel } : {}),
    ...(buckets
      ? {
          buckets: buckets.map((b) => ({
            ...b,
            label: t(`subscription.summary.antigravityBuckets.${b.key}`)
          }))
        }
      : {})
  };
}

function CodexSubscriptionCard({
  accounts,
  equivalent,
  t,
  tz,
  locale,
  now
}: { accounts: QuotaLatestProvider[]; equivalent?: ProviderEquivalentEstimate | null } & SnapshotContext) {
  return (
    <Card extra="p-6" data-provider="codex-chatgpt">
      <div className="mb-4 flex items-center gap-2">
        <span className="inline-flex h-9 w-9 items-center justify-center rounded-full bg-brand-500/10 text-brand-500">
          <MdBolt className="h-5 w-5" />
        </span>
        <h3 className="text-lg font-bold text-navy-700 dark:text-white">{t("subscription.codex.title")}</h3>
      </div>
      <p className="mb-2 text-xs font-medium text-gray-600 dark:text-gray-400">{t("subscription.codex.latestSnapshot")}</p>
      <p className="mb-4 text-xs text-gray-500 dark:text-gray-400">{t("subscription.codex.windowTimesHint")}</p>
      <AccountSnapshot codex={accounts[0]} t={t} tz={tz} locale={locale} now={now} />
      {equivalent && <EquivalentMonthlyCallout estimate={equivalent} t={t} locale={locale} />}
      {accounts.length > 1 && (
        <details className="mt-5 border-t border-gray-200 pt-4 dark:border-white/10">
          <summary className="cursor-pointer text-sm font-medium text-navy-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-500 dark:text-white">
            {t("subscription.codex.otherAccounts", { count: accounts.length - 1 })}
          </summary>
          <div className="mt-4 space-y-5">
            {accounts.slice(1).map((codex) => (
              <AccountSnapshot key={codex.accountKey} codex={codex} t={t} tz={tz} locale={locale} now={now} />
            ))}
          </div>
        </details>
      )}
    </Card>
  );
}

const ANTIGRAVITY_GROUP_ORDER = ["Gemini Models", "Claude and GPT models"];
const UNIT_ORDER_SECONDS = { second: 1, minute: 60, hour: 3600, day: 86400, week: 604800 } as const;

function windowSortSeconds(window: QuotaLatestWindow): number {
  const duration = getQuotaWindowDuration(window.rawJson);
  if (!duration) return Number.POSITIVE_INFINITY;
  return duration.value * UNIT_ORDER_SECONDS[duration.unit];
}

function groupAntigravityWindows(windows: QuotaLatestWindow[], defaultGroup: string) {
  const grouped = new Map<string, QuotaLatestWindow[]>();
  for (const w of windows) {
    const raw = w.rawJson as { group?: unknown } | null;
    const group = typeof raw?.group === "string" && raw.group.trim() ? raw.group.trim() : defaultGroup;
    const list = grouped.get(group) ?? [];
    list.push(w);
    grouped.set(group, list);
  }
  const rank = (name: string) => {
    const idx = ANTIGRAVITY_GROUP_ORDER.indexOf(name);
    return idx >= 0 ? idx : ANTIGRAVITY_GROUP_ORDER.length;
  };
  return Array.from(grouped.entries())
    .sort(([a], [b]) => {
      const ra = rank(a);
      const rb = rank(b);
      if (ra !== rb) return ra - rb;
      return a < b ? -1 : a > b ? 1 : 0;
    })
    .map(([group, rows]) => ({
      group,
      windows: [...rows].sort((a, b) => {
        const sa = windowSortSeconds(a);
        const sb = windowSortSeconds(b);
        if (sa !== sb) return sa - sb;
        return a.windowKey < b.windowKey ? -1 : a.windowKey > b.windowKey ? 1 : 0;
      }),
    }));
}

function AntigravitySubscriptionCard({
  accounts,
  equivalent,
  t,
  tz,
  locale,
  now
}: { accounts: QuotaLatestProvider[]; equivalent?: ProviderEquivalentEstimate | null } & SnapshotContext) {
  return (
    <Card extra="p-6" data-provider="antigravity">
      <div className="mb-4 flex items-center gap-2">
        <span className="inline-flex h-9 w-9 items-center justify-center rounded-full bg-sky-500/10 text-sky-500">
          <MdBolt className="h-5 w-5" />
        </span>
        <h3 className="text-lg font-bold text-navy-700 dark:text-white">{t("subscription.antigravity.title")}</h3>
      </div>
      <p className="mb-2 text-xs font-medium text-gray-600 dark:text-gray-400">{t("subscription.antigravity.latestSnapshot")}</p>
      <p className="mb-4 text-xs text-gray-500 dark:text-gray-400">{t("subscription.antigravity.windowTimesHint")}</p>
      <AntigravityAccountSnapshot account={accounts[0]} t={t} tz={tz} locale={locale} now={now} />
      {equivalent && <EquivalentMonthlyCallout estimate={equivalent} t={t} locale={locale} />}
      {accounts.length > 1 && (
        <details className="mt-5 border-t border-gray-200 pt-4 dark:border-white/10">
          <summary className="cursor-pointer text-sm font-medium text-navy-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-500 dark:text-white">
            {t("subscription.antigravity.otherAccounts", { count: accounts.length - 1 })}
          </summary>
          <div className="mt-4 space-y-5">
            {accounts.slice(1).map((account) => (
              <AntigravityAccountSnapshot key={account.accountKey} account={account} t={t} tz={tz} locale={locale} now={now} />
            ))}
          </div>
        </details>
      )}
    </Card>
  );
}

function AntigravityAccountSnapshot({ account, t, tz, locale, now }: { account: QuotaLatestProvider } & SnapshotContext) {
  const reportedAt = getQuotaFreshness({ capturedAt: account.capturedAt }, now).capturedAt;
  const reportedTime = reportedAt != null ? formatQuotaTimestamp(reportedAt, locale, tz) : t("subscription.codex.timeUnknown");
  const groups = groupAntigravityWindows(account.windows, t("subscription.antigravity.defaultGroup"));

  return (
    <section data-account-key={account.accountKey}>
      <p className="mb-3 break-all text-xs text-gray-500">
        {t("subscription.antigravity.accountLabel", { account: account.accountKey })}
      </p>
      <div className="space-y-4">
        {groups.map(({ group, windows }) => (
          <div key={group} className="space-y-2.5">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-gray-600 dark:text-gray-300">{group}</h4>
            <div className="space-y-3">
              {windows.map((w) => (
                <RateLimitRow key={w.windowKey} window={w} t={t} tz={tz} locale={locale} now={now} />
              ))}
            </div>
          </div>
        ))}
      </div>
      <p className="mt-4 break-words text-xs text-gray-500 dark:text-gray-400">
        {account.capturedBy?.name
          ? t("subscription.footer.viaDevice", { device: account.capturedBy.name, time: reportedTime })
          : t("subscription.footer.reportedAt", { time: reportedTime })}
      </p>
    </section>
  );
}

function GrokSubscriptionCard({
  accounts,
  equivalent,
  t,
  tz,
  locale,
  now
}: { accounts: QuotaLatestProvider[]; equivalent?: ProviderEquivalentEstimate | null } & SnapshotContext) {
  return (
    <Card extra="p-6" data-provider="grok-build">
      <div className="mb-4 flex items-center gap-2">
        <span className="inline-flex h-9 w-9 items-center justify-center rounded-full bg-orange-500/10 text-orange-500">
          <MdBolt className="h-5 w-5" />
        </span>
        <h3 className="text-lg font-bold text-navy-700 dark:text-white">{t("subscription.grok.title")}</h3>
      </div>
      <p className="mb-2 text-xs font-medium text-gray-600 dark:text-gray-400">{t("subscription.grok.latestSnapshot")}</p>
      <p className="mb-4 text-xs text-gray-500 dark:text-gray-400">{t("subscription.grok.windowTimesHint")}</p>
      <GrokAccountSnapshot account={accounts[0]} t={t} tz={tz} locale={locale} now={now} />
      {equivalent && <EquivalentMonthlyCallout estimate={equivalent} t={t} locale={locale} />}
      {accounts.length > 1 && (
        <details className="mt-5 border-t border-gray-200 pt-4 dark:border-white/10">
          <summary className="cursor-pointer text-sm font-medium text-navy-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-500 dark:text-white">
            {t("subscription.grok.otherAccounts", { count: accounts.length - 1 })}
          </summary>
          <div className="mt-4 space-y-5">
            {accounts.slice(1).map((account) => (
              <GrokAccountSnapshot key={account.accountKey} account={account} t={t} tz={tz} locale={locale} now={now} />
            ))}
          </div>
        </details>
      )}
    </Card>
  );
}

function GrokAccountSnapshot({ account, t, tz, locale, now }: { account: QuotaLatestProvider } & SnapshotContext) {
  const planRow = account.windows.find((w) => w.windowKey === "plan");
  const poolRow = account.windows.find((w) => w.windowKey === "credits_pool");
  const onDemandRow = account.windows.find((w) => w.windowKey === "on_demand");
  const planLabel = (planRow?.rawJson as { label?: string } | null)?.label ?? "—";
  const reportedAt = getQuotaFreshness({ capturedAt: account.capturedAt }, now).capturedAt;
  const reportedTime = reportedAt != null ? formatQuotaTimestamp(reportedAt, locale, tz) : t("subscription.codex.timeUnknown");

  const poolRaw = poolRow?.rawJson as { products?: Array<{ product?: string; usagePercent?: number }> } | null;
  const poolFreshness = poolRow ? getQuotaFreshness(poolRow, now) : { pendingRefresh: true };
  const products =
    !poolFreshness.pendingRefresh && Array.isArray(poolRaw?.products)
      ? poolRaw.products.filter(
          (item): item is { product: string; usagePercent: number } =>
            typeof item?.product === "string" && typeof item?.usagePercent === "number"
        )
      : [];

  return (
    <section data-account-key={account.accountKey}>
      <div className="mb-3">
        <p className="break-all text-xs text-gray-500">
          {t("subscription.grok.accountLabel", { account: account.accountKey })}
        </p>
        {planRow && (
          <div className="text-xs text-gray-500" data-window-key="plan">
            <p>{t("subscription.grok.planLabel", { plan: planLabel })}</p>
            <CaptureTime window={planRow} t={t} tz={tz} locale={locale} now={now} />
          </div>
        )}
      </div>
      <div className="space-y-3">
        {poolRow && (
          <RateLimitRow
            window={poolRow}
            labelOverride={getQuotaWindowDuration(poolRow.rawJson) == null ? t("subscription.grok.creditsPoolRemaining") : undefined}
            t={t}
            tz={tz}
            locale={locale}
            now={now}
          />
        )}
        {onDemandRow && (
          <RateLimitRow
            window={onDemandRow}
            labelOverride={getQuotaWindowDuration(onDemandRow.rawJson) == null ? t("subscription.grok.onDemandRemaining") : undefined}
            t={t}
            tz={tz}
            locale={locale}
            now={now}
          />
        )}
      </div>
      {products.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5 text-xs text-gray-600 dark:text-gray-300">
          <span className="text-gray-500 dark:text-gray-400">{t("subscription.grok.productShareTitle")}:</span>
          {products.map((item) => (
            <span
              key={item.product}
              className="rounded-md bg-orange-50 px-2 py-0.5 text-xs font-medium text-orange-700 dark:bg-orange-500/15 dark:text-orange-300"
            >
              {item.product}: {Math.round(item.usagePercent)}%
            </span>
          ))}
        </div>
      )}
      <p className="mt-4 break-words text-xs text-gray-500 dark:text-gray-400">
        {account.capturedBy?.name
          ? t("subscription.footer.viaDevice", { device: account.capturedBy.name, time: reportedTime })
          : t("subscription.footer.reportedAt", { time: reportedTime })}
      </p>
    </section>
  );
}

function CursorSubscriptionCard({
  accounts,
  equivalent,
  t,
  tz,
  locale,
  now
}: { accounts: QuotaLatestProvider[]; equivalent?: ProviderEquivalentEstimate | null } & SnapshotContext) {
  return (
    <Card extra="p-6" data-provider="cursor">
      <div className="mb-4 flex items-center gap-2">
        <span className="inline-flex h-9 w-9 items-center justify-center rounded-full bg-indigo-500/10 text-indigo-500">
          <MdBolt className="h-5 w-5" />
        </span>
        <h3 className="text-lg font-bold text-navy-700 dark:text-white">{t("subscription.cursor.title")}</h3>
      </div>
      <p className="mb-2 text-xs font-medium text-gray-600 dark:text-gray-400">{t("subscription.cursor.latestSnapshot")}</p>
      <p className="mb-4 text-xs text-gray-500 dark:text-gray-400">{t("subscription.cursor.windowTimesHint")}</p>
      <CursorAccountSnapshot account={accounts[0]} t={t} tz={tz} locale={locale} now={now} />
      {equivalent && <EquivalentMonthlyCallout estimate={equivalent} t={t} locale={locale} />}
      {accounts.length > 1 && (
        <details className="mt-5 border-t border-gray-200 pt-4 dark:border-white/10">
          <summary className="cursor-pointer text-sm font-medium text-navy-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-500 dark:text-white">
            {t("subscription.cursor.otherAccounts", { count: accounts.length - 1 })}
          </summary>
          <div className="mt-4 space-y-5">
            {accounts.slice(1).map((account) => (
              <CursorAccountSnapshot key={account.accountKey} account={account} t={t} tz={tz} locale={locale} now={now} />
            ))}
          </div>
        </details>
      )}
    </Card>
  );
}

function CursorAccountSnapshot({ account, t, tz, locale, now }: { account: QuotaLatestProvider } & SnapshotContext) {
  const planRow = account.windows.find((w) => w.windowKey === "plan");
  const includedRow = account.windows.find((w) => w.windowKey === "plan_included");
  const autoRow = account.windows.find((w) => w.windowKey === "plan_auto");
  const apiRow = account.windows.find((w) => w.windowKey === "plan_api");
  const onDemandRow = account.windows.find((w) => w.windowKey === "on_demand");
  const planLabel = (planRow?.rawJson as { label?: string } | null)?.label ?? "—";
  const reportedAt = getQuotaFreshness({ capturedAt: account.capturedAt }, now).capturedAt;
  const reportedTime = reportedAt != null ? formatQuotaTimestamp(reportedAt, locale, tz) : t("subscription.codex.timeUnknown");

  return (
    <section data-account-key={account.accountKey}>
      <div className="mb-3">
        <p className="break-all text-xs text-gray-500">
          {t("subscription.cursor.accountLabel", { account: account.accountKey })}
        </p>
        {planRow && (
          <div className="text-xs text-gray-500" data-window-key="plan">
            <p>{t("subscription.cursor.planLabel", { plan: planLabel })}</p>
            <CaptureTime window={planRow} t={t} tz={tz} locale={locale} now={now} />
          </div>
        )}
      </div>
      <div className="space-y-3">
        {includedRow && <RateLimitRow window={includedRow} labelOverride={t("subscription.cursor.includedRemaining")} t={t} tz={tz} locale={locale} now={now} />}
        {autoRow && <RateLimitRow window={autoRow} labelOverride={t("subscription.cursor.autoRemaining")} t={t} tz={tz} locale={locale} now={now} />}
        {apiRow && <RateLimitRow window={apiRow} labelOverride={t("subscription.cursor.apiRemaining")} t={t} tz={tz} locale={locale} now={now} />}
        {onDemandRow && <RateLimitRow window={onDemandRow} labelOverride={t("subscription.cursor.onDemandRemaining")} t={t} tz={tz} locale={locale} now={now} />}
      </div>
      <p className="mt-4 break-words text-xs text-gray-500 dark:text-gray-400">
        {account.capturedBy?.name
          ? t("subscription.footer.viaDevice", { device: account.capturedBy.name, time: reportedTime })
          : t("subscription.footer.reportedAt", { time: reportedTime })}
      </p>
    </section>
  );
}

function formatCentsCurrency(cents: number, currency: string, locale: string): string {
  const amount = cents / 100;
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `$${amount.toFixed(2)}`;
  }
}

function KimiSubscriptionCard({
  accounts,
  equivalent,
  t,
  tz,
  locale,
  now
}: { accounts: QuotaLatestProvider[]; equivalent?: ProviderEquivalentEstimate | null } & SnapshotContext) {
  return (
    <Card extra="p-6" data-provider="kimi-code">
      <div className="mb-4 flex items-center gap-2">
        <span className="inline-flex h-9 w-9 items-center justify-center rounded-full bg-teal-500/10 text-teal-600 dark:text-teal-400">
          <MdBolt className="h-5 w-5" />
        </span>
        <h3 className="text-lg font-bold text-navy-700 dark:text-white">{t("subscription.kimi.title")}</h3>
      </div>
      <p className="mb-2 text-xs font-medium text-gray-600 dark:text-gray-400">{t("subscription.kimi.latestSnapshot")}</p>
      <p className="mb-4 text-xs text-gray-500 dark:text-gray-400">{t("subscription.kimi.windowTimesHint")}</p>
      <KimiAccountSnapshot account={accounts[0]} t={t} tz={tz} locale={locale} now={now} />
      {equivalent && <EquivalentMonthlyCallout estimate={equivalent} t={t} locale={locale} />}
      {accounts.length > 1 && (
        <details className="mt-5 border-t border-gray-200 pt-4 dark:border-white/10">
          <summary className="cursor-pointer text-sm font-medium text-navy-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-500 dark:text-white">
            {t("subscription.kimi.otherAccounts", { count: accounts.length - 1 })}
          </summary>
          <div className="mt-4 space-y-5">
            {accounts.slice(1).map((account) => (
              <KimiAccountSnapshot key={account.accountKey} account={account} t={t} tz={tz} locale={locale} now={now} />
            ))}
          </div>
        </details>
      )}
    </Card>
  );
}

function KimiAccountSnapshot({ account, t, tz, locale, now }: { account: QuotaLatestProvider } & SnapshotContext) {
  const monthCodeRow = account.windows.find((w) => w.windowKey === "limit_month_code");
  const monthTotalRow = account.windows.find((w) => w.windowKey === "limit_month_total");
  const weekRow = account.windows.find((w) => w.windowKey === "limit_7d");
  const fiveHourRow = account.windows.find((w) => w.windowKey === "limit_5h");
  const boosterRow = account.windows.find((w) => w.windowKey === "booster_wallet");

  const reportedAt = getQuotaFreshness({ capturedAt: account.capturedAt }, now).capturedAt;
  const reportedTime = reportedAt != null ? formatQuotaTimestamp(reportedAt, locale, tz) : t("subscription.codex.timeUnknown");

  const boosterRaw = boosterRow?.rawJson as {
    balanceCents?: number;
    totalCents?: number;
    monthlyChargeLimitEnabled?: boolean;
    monthlyChargeLimitCents?: number;
    monthlyUsedCents?: number;
    currency?: string;
  } | null;
  const boosterPending = boosterRow
    ? getQuotaFreshness({ capturedAt: boosterRow.capturedAt }, now).pendingRefresh
    : true;
  const currency = typeof boosterRaw?.currency === "string" && boosterRaw.currency.trim() ? boosterRaw.currency.trim() : "USD";
  const hasBoosterBalance =
    typeof boosterRaw?.balanceCents === "number" &&
    Number.isFinite(boosterRaw.balanceCents) &&
    typeof boosterRaw?.totalCents === "number" &&
    Number.isFinite(boosterRaw.totalCents) &&
    boosterRaw.totalCents > 0;
  const hasBoosterMonthlyCap =
    boosterRaw?.monthlyChargeLimitEnabled === true &&
    typeof boosterRaw.monthlyUsedCents === "number" &&
    Number.isFinite(boosterRaw.monthlyUsedCents) &&
    typeof boosterRaw.monthlyChargeLimitCents === "number" &&
    Number.isFinite(boosterRaw.monthlyChargeLimitCents) &&
    boosterRaw.monthlyChargeLimitCents > 0;

  return (
    <section data-account-key={account.accountKey}>
      <div className="mb-3">
        <p className="break-all text-xs text-gray-500">
          {t("subscription.kimi.accountLabel", { account: account.accountKey })}
        </p>
      </div>
      <div className="space-y-3">
        {monthCodeRow && (
          <RateLimitRow
            window={monthCodeRow}
            labelOverride={t("subscription.kimi.limitMonthCodeRemaining")}
            t={t}
            tz={tz}
            locale={locale}
            now={now}
          />
        )}
        {monthTotalRow && (
          <RateLimitRow
            window={monthTotalRow}
            labelOverride={t("subscription.kimi.limitMonthTotalRemaining")}
            t={t}
            tz={tz}
            locale={locale}
            now={now}
          />
        )}
        {weekRow && (
          <RateLimitRow
            window={weekRow}
            labelOverride={t("subscription.kimi.limit7dRemaining")}
            t={t}
            tz={tz}
            locale={locale}
            now={now}
          />
        )}
        {fiveHourRow && (
          <RateLimitRow
            window={fiveHourRow}
            labelOverride={t("subscription.kimi.limit5hRemaining")}
            t={t}
            tz={tz}
            locale={locale}
            now={now}
          />
        )}
      </div>
      {boosterRow && (hasBoosterBalance || boosterPending) && (
        <div className="mt-3 rounded-lg bg-teal-50/70 px-3 py-2 text-xs text-teal-800 dark:bg-teal-500/10 dark:text-teal-200" data-window-key="booster_wallet">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium">{t("subscription.kimi.boosterWallet")}</span>
            {boosterPending ? (
              <span className="font-medium text-gray-500 dark:text-gray-400">
                — <span className="ml-1">{t("subscription.codex.pendingRefresh")}</span>
              </span>
            ) : (
              <span className="font-semibold tabular-nums">
                {t("subscription.kimi.boosterBalance", {
                  remaining: formatCentsCurrency(boosterRaw!.balanceCents!, currency, locale),
                  total: formatCentsCurrency(boosterRaw!.totalCents!, currency, locale),
                })}
              </span>
            )}
          </div>
          {!boosterPending && hasBoosterMonthlyCap && (
            <p className="mt-0.5 text-[11px] opacity-80">
              {t("subscription.kimi.boosterMonthlyLimit", {
                used: formatCentsCurrency(boosterRaw!.monthlyUsedCents!, currency, locale),
                limit: formatCentsCurrency(boosterRaw!.monthlyChargeLimitCents!, currency, locale),
              })}
            </p>
          )}
          <div className="mt-1">
            <CaptureTime window={boosterRow} t={t} tz={tz} locale={locale} now={now} />
          </div>
        </div>
      )}
      <p className="mt-4 break-words text-xs text-gray-500 dark:text-gray-400">
        {account.capturedBy?.name
          ? t("subscription.footer.viaDevice", { device: account.capturedBy.name, time: reportedTime })
          : t("subscription.footer.reportedAt", { time: reportedTime })}
      </p>
    </section>
  );
}

function EmptyStateCard({ t }: { t: Translator }) {
  return (
    <Card extra="px-5 py-3.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span className="inline-flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-brand-500/10 text-brand-500">
            <MdBolt className="h-4 w-4" />
          </span>
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <h3 className="text-sm font-bold text-navy-700 dark:text-white">{t("subscription.title")}</h3>
            <p className="text-xs text-gray-600 dark:text-gray-400">
              {t("subscription.empty.title")} · {t("subscription.empty.hint")}
            </p>
          </div>
        </div>
        <a
          href="https://github.com/openai/codex"
          target="_blank"
          rel="noreferrer"
          className="inline-flex flex-shrink-0 items-center gap-1 text-xs font-medium text-brand-500 hover:underline"
        >
          {t("subscription.empty.installLink")} →
        </a>
      </div>
    </Card>
  );
}

function AccountSnapshot({ codex, t, tz, locale, now }: { codex: QuotaLatestProvider } & SnapshotContext) {
  const planRow = codex.windows.find((w) => w.windowKey === "plan");
  const primaryRow = codex.windows.find((w) => w.windowKey === "rate_limit_primary");
  const secondaryRow = codex.windows.find((w) => w.windowKey === "rate_limit_secondary");
  const codeReviewPrimary = codex.windows.find((w) => w.windowKey === "code_review_rate_limit_primary");
  const codeReviewSecondary = codex.windows.find((w) => w.windowKey === "code_review_rate_limit_secondary");
  const creditRow = codex.windows.find((w) => w.windowKey === "credit_balance");
  const planLabel = (planRow?.rawJson as { label?: string } | null)?.label ?? "—";
  const creditRaw = creditRow?.rawJson as { balance?: number; unlimited?: boolean } | null;
  const creditPending = getQuotaFreshness({ capturedAt: creditRow?.capturedAt }, now).pendingRefresh;
  const creditValue = creditPending ? null : creditRaw?.unlimited === true ? "∞" :
    typeof creditRaw?.balance === "number" && Number.isFinite(creditRaw.balance) && creditRaw.balance >= 0
      ? formatUsd(creditRaw.balance) : null;
  const reportedAt = getQuotaFreshness({ capturedAt: codex.capturedAt }, now).capturedAt;
  const reportedTime = reportedAt != null ? formatQuotaTimestamp(reportedAt, locale, tz) : t("subscription.codex.timeUnknown");

  return (
    <section data-account-key={codex.accountKey}>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="break-all text-xs text-gray-500">
            {t("subscription.codex.accountLabel", { account: codex.accountKey })}
          </p>
          {planRow && (
            <div className="text-xs text-gray-500" data-window-key="plan">
              <p>{t("subscription.codex.planLabel", { plan: planLabel })}</p>
              <CaptureTime window={planRow} t={t} tz={tz} locale={locale} now={now} />
            </div>
          )}
        </div>
        {creditRow && (
          <div className="text-right" data-window-key="credit_balance">
            <div className="text-xs text-gray-500">{t("subscription.codex.creditBalance")}</div>
            <div className="text-lg font-bold text-navy-700 dark:text-white">
              {creditValue ?? "—"}
            </div>
            {creditValue == null && <p className="text-xs text-gray-500">{t(creditPending ? "subscription.codex.pendingRefresh" : "subscription.codex.unknownValue")}</p>}
            <CaptureTime window={creditRow} t={t} tz={tz} locale={locale} now={now} />
          </div>
        )}
      </div>

      <div className="space-y-3">
        {primaryRow && <RateLimitRow window={primaryRow} t={t} tz={tz} locale={locale} now={now} />}
        {secondaryRow && <RateLimitRow window={secondaryRow} t={t} tz={tz} locale={locale} now={now} />}
        {codeReviewPrimary && <RateLimitRow codeReview window={codeReviewPrimary} t={t} tz={tz} locale={locale} now={now} />}
        {codeReviewSecondary && <RateLimitRow codeReview window={codeReviewSecondary} t={t} tz={tz} locale={locale} now={now} />}
      </div>

      <p className="mt-4 break-words text-xs text-gray-500 dark:text-gray-400">
        {codex.capturedBy?.name
          ? t("subscription.footer.viaDevice", { device: codex.capturedBy.name, time: reportedTime })
          : t("subscription.footer.reportedAt", { time: reportedTime })}
      </p>
    </section>
  );
}

function CaptureTime({ window, t, tz, locale, now }: { window: QuotaLatestWindow } & SnapshotContext) {
  const { capturedAt } = getQuotaFreshness({ capturedAt: window.capturedAt }, now);
  return (
    <p className="text-xs text-gray-500 dark:text-gray-400">
      {capturedAt != null
        ? t("subscription.codex.capturedAt", { time: formatQuotaTimestamp(capturedAt, locale, tz) })
        : t("subscription.codex.captureTimeUnknown")}
    </p>
  );
}

function RateLimitRow({ codeReview = false, labelOverride, window: w, t, tz, locale, now }: { codeReview?: boolean; labelOverride?: string; window: QuotaLatestWindow } & SnapshotContext) {
  const duration = getQuotaWindowDuration(w.rawJson);
  const period = duration == null ? t("subscription.codex.windowUnknown") :
    duration.unit === "week" && duration.value === 1 ? t("subscription.codex.windowWeekly") :
    new Intl.NumberFormat(locale, { style: "unit", unit: duration.unit, unitDisplay: "long" }).format(duration.value);
  const label = labelOverride ?? t(codeReview ? "subscription.codex.codeReviewRemaining" : "subscription.codex.rateRemaining", { window: period });
  // Display as REMAINING capacity (matches Codex CLI's terminology). Bar
  // is full at 100% remaining and empties as the user spends quota. Color
  // thresholds invert: low remaining = danger, high remaining = healthy.
  const { pendingRefresh, resetsAt } = getQuotaFreshness(w, now);
  const remaining = getQuotaRemaining(w.utilization, pendingRefresh);
  const barColor =
    remaining == null ? "bg-gray-200 dark:bg-white/10" :
    remaining <= 10 ? "bg-red-500" :
    remaining <= 30 ? "bg-amber-500" :
    "bg-brand-500";
  return (
    <div data-window-key={w.windowKey}>
      <div className="mb-1 flex flex-wrap items-start justify-between gap-x-3 gap-y-1 text-xs text-gray-600 dark:text-gray-400">
        <span>{label}</span>
        <span>
          {remaining != null ? `${remaining}%` : "—"}
          {remaining == null && (
            <span className="ml-2">{t(pendingRefresh ? "subscription.codex.pendingRefresh" : "subscription.codex.unknownValue")}</span>
          )}
        </span>
      </div>
      <div className="h-2 w-full overflow-hidden rounded-full bg-gray-100 dark:bg-white/5" aria-hidden="true">
        {remaining != null && <div className={`h-full ${barColor}`} style={{ width: `${remaining}%` }} />}
      </div>
      <div className="mt-1 space-y-0.5 text-xs text-gray-500 dark:text-gray-400">
        <CaptureTime window={w} t={t} tz={tz} locale={locale} now={now} />
        {w.resetsAt != null && (
          <p>
            {resetsAt != null
              ? t(resetsAt <= now ? "subscription.codex.resetPassed" : "subscription.codex.resetsAt", { time: formatQuotaTimestamp(resetsAt, locale, tz) })
              : t("subscription.codex.resetTimeUnknown")}
          </p>
        )}
      </div>
    </div>
  );
}

const CONFIDENCE_BADGE_CLASS: Record<EquivalentConfidence, string> = {
  high: "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300",
  medium: "bg-sky-100 text-sky-700 dark:bg-sky-500/20 dark:text-sky-300",
  low: "bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300"
};

function formatWindowSecondsLabel(seconds: number | null, t: Translator, locale: string): string {
  if (seconds == null || !Number.isSafeInteger(seconds) || seconds <= 0) {
    return t("subscription.codex.windowUnknown");
  }
  const duration = getQuotaWindowDuration({ limit_window_seconds: seconds });
  if (!duration) {
    return t("subscription.codex.windowUnknown");
  }
  if (duration.unit === "week" && duration.value === 1) {
    return t("subscription.codex.windowWeekly");
  }
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit: duration.unit,
    unitDisplay: "long"
  }).format(duration.value);
}

function EquivalentMonthlyCallout({
  estimate,
  t,
  locale
}: {
  estimate: ProviderEquivalentEstimate;
  t: Translator;
  locale: string;
}) {
  const isOk = estimate.status === "ok" && estimate.equivalentMonthlyUsd != null;
  const displayValue = isOk
    ? t("subscription.equivalent.monthlyValue", {
        amount: formatEquivalentMonthlyUsd(estimate.equivalentMonthlyUsd)
      })
    : "—";

  const periodLabel = formatWindowSecondsLabel(estimate.windowSeconds, t, locale);
  const caveats: string[] = [];

  if (estimate.partialPools) {
    caveats.push(t("subscription.equivalent.caveats.partialPools"));
  }
  if (isOk && estimate.unpricedTokens > 0) {
    caveats.push(
      t("subscription.equivalent.caveats.unpricedTokens", {
        tokens: formatTokens(estimate.unpricedTokens)
      })
    );
  }
  if (estimate.unattributedTokens > 0) {
    caveats.push(
      t("subscription.equivalent.caveats.unattributedTokens", {
        tokens: formatTokens(estimate.unattributedTokens)
      })
    );
  }
  if (isOk && estimate.grokProductBasis === "GrokBuild") {
    caveats.push(t("subscription.equivalent.caveats.grokBuildBasis"));
  } else if (isOk && estimate.grokProductBasis === "total_pool") {
    caveats.push(t("subscription.equivalent.caveats.grokTotalPoolBasis"));
  }
  if (estimate.multiAccountCaveat) {
    caveats.push(t("subscription.equivalent.caveats.multiAccount"));
  }
  if (estimate.planChangedWithinLookback && estimate.currentPlanLabel) {
    caveats.push(
      t("subscription.equivalent.caveats.planChanged", {
        plan: estimate.currentPlanLabel
      })
    );
  }
  if (isOk && estimate.usedShortWindowFallback) {
    caveats.push(
      t("subscription.equivalent.caveats.shortWindow", {
        window: periodLabel
      })
    );
  }

  return (
    <div
      data-equivalent-provider={estimate.provider}
      data-equivalent-status={estimate.status}
      className="mt-4 rounded-xl border border-gray-200/80 bg-gray-50/70 p-3.5 dark:border-white/10 dark:bg-white/[0.03]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold text-gray-600 dark:text-gray-300">
          {t("subscription.equivalent.title")}
        </span>
        <div className="flex items-center gap-2">
          <span className="text-sm font-bold tabular-nums text-navy-700 dark:text-white">
            {displayValue}
          </span>
          {isOk && estimate.confidence && (
            <span
              data-equivalent-confidence={estimate.confidence}
              className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${CONFIDENCE_BADGE_CLASS[estimate.confidence]}`}
            >
              {t(`subscription.equivalent.confidence.${estimate.confidence}`)}
            </span>
          )}
        </div>
      </div>

      {isOk ? (
        estimate.pools.length > 1 ? (
          <div className="mt-2 space-y-1.5">
            <p className="text-[11px] text-gray-500 dark:text-gray-400">
              {t("subscription.equivalent.basisMultiPool")}
            </p>
            <div className="space-y-1">
              {estimate.pools.map((pool) => {
                const poolLabel =
                  pool.poolKey === "gemini" || pool.poolKey === "thirdParty"
                    ? t(`subscription.summary.antigravityBuckets.${pool.poolKey}`)
                    : pool.poolKey;
                return (
                  <div
                    key={pool.poolKey}
                    data-equivalent-pool={pool.poolKey}
                    className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-600 dark:text-gray-300"
                  >
                    <span className="font-medium">{poolLabel}</span>
                    {pool.status === "ok" && pool.equivalentMonthlyUsd != null ? (
                      <span className="tabular-nums">
                        <span className="font-semibold text-navy-700 dark:text-white">
                          {t("subscription.equivalent.monthlyValue", {
                            amount: formatEquivalentMonthlyUsd(pool.equivalentMonthlyUsd)
                          })}
                        </span>{" "}
                        <span className="text-[11px] text-gray-500 dark:text-gray-400">
                          (
                          {t("subscription.equivalent.poolRow", {
                            cost: formatUsd(pool.observedCostUsd),
                            monthShare: (pool.observedMonthShare * 100).toFixed(1)
                          })}
                          )
                        </span>
                      </span>
                    ) : (
                      <span className="text-[11px] text-gray-500 dark:text-gray-400">
                        {t(`subscription.equivalent.poolStatusShort.${pool.status}`)}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <p className="mt-1.5 text-[11px] text-gray-500 dark:text-gray-400">
            {t("subscription.equivalent.basis", {
              cycles: estimate.cycleCount,
              window: periodLabel,
              cost: formatUsd(estimate.observedCostUsd),
              monthShare: (estimate.observedMonthShare * 100).toFixed(1)
            })}
          </p>
        )
      ) : (
        <p className="mt-1.5 text-[11px] text-gray-500 dark:text-gray-400">
          {estimate.status === "insufficient_sample"
            ? t("subscription.equivalent.status.insufficient_sample", {
                observedPct: Math.round(estimate.observedWindowUnits * 100)
              })
            : t(`subscription.equivalent.status.${estimate.status}`)}
        </p>
      )}

      {caveats.length > 0 && (
        <div className="mt-2 space-y-0.5 text-[11px] text-gray-500 dark:text-gray-400">
          {caveats.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
      )}
    </div>
  );
}
