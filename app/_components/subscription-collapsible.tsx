"use client";

import React, { useId, useState } from "react";
import { MdBolt, MdExpandMore } from "react-icons/md";
import type { ProviderQuotaSummary, QuotaSummaryBucket, QuotaSummaryTone } from "@/shared/quota-presentation";

export type SubscriptionSummaryBucketItem = QuotaSummaryBucket & {
  label: string;
};

export type SubscriptionSummaryItem = Omit<ProviderQuotaSummary, "buckets"> & {
  label: string;
  buckets?: SubscriptionSummaryBucketItem[];
  equivalentLabel?: string | null;
};

export type SubscriptionEquivalentTotalChip = {
  label: string;
  value: string;
  tooltip?: string;
};

const DOT_CLASS_BY_TONE: Record<QuotaSummaryTone, string> = {
  healthy: "bg-emerald-500",
  warning: "bg-amber-500",
  danger: "bg-red-500",
  pending: "bg-gray-400 dark:bg-gray-500",
  unknown: "bg-gray-400 dark:bg-gray-500"
};

const PILL_CLASS_BY_TONE: Record<QuotaSummaryTone, string> = {
  healthy: "border-gray-200 bg-gray-50/90 text-navy-700 dark:border-white/10 dark:bg-white/5 dark:text-white",
  warning: "border-amber-300/80 bg-amber-50 text-amber-800 dark:border-amber-500/35 dark:bg-amber-500/15 dark:text-amber-300",
  danger: "border-red-300 bg-red-50 font-semibold text-red-700 dark:border-red-500/40 dark:bg-red-500/15 dark:text-red-300",
  pending: "border-gray-200 bg-gray-50/70 text-gray-500 dark:border-white/10 dark:bg-white/5 dark:text-gray-400",
  unknown: "border-gray-200 bg-gray-50/70 text-gray-500 dark:border-white/10 dark:bg-white/5 dark:text-gray-400"
};

const BUCKET_TEXT_CLASS_BY_TONE: Record<QuotaSummaryTone, string> = {
  healthy: "text-navy-700 dark:text-white",
  warning: "text-amber-700 dark:text-amber-300",
  danger: "text-red-600 dark:text-red-300",
  pending: "text-gray-500 dark:text-gray-400",
  unknown: "text-gray-500 dark:text-gray-400"
};

function formatQuotaSummaryValue(
  remaining: number | null,
  tone: QuotaSummaryTone,
  pendingRefreshLabel: string
): string {
  if (remaining != null) return `${remaining}%`;
  return tone === "pending" ? pendingRefreshLabel : "—";
}

function resolveBarBorderClass(summaries: SubscriptionSummaryItem[]): string {
  if (summaries.some((s) => s.tone === "danger")) {
    return "border-red-200 dark:border-red-500/35";
  }
  if (summaries.some((s) => s.tone === "warning")) {
    return "border-amber-200 dark:border-amber-500/35";
  }
  return "border-gray-200 dark:border-white/10";
}

/**
 * Compact collapsible bar for homepage coding quota cards. Defaults to
 * collapsed on initial load while preserving manual expand state across
 * AutoRefresh router refreshes.
 */
export function SubscriptionCollapsible({
  title,
  expandLabel,
  collapseLabel,
  pendingRefreshLabel,
  summaries,
  equivalentTotal,
  children
}: {
  title: string;
  expandLabel: string;
  collapseLabel: string;
  pendingRefreshLabel: string;
  summaries: SubscriptionSummaryItem[];
  equivalentTotal?: SubscriptionEquivalentTotalChip | null;
  children: React.ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  const barBorderClass = resolveBarBorderClass(summaries);

  return (
    <section data-subscription-collapsible="true">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((prev) => !prev)}
        className={`flex w-full flex-wrap items-center justify-between gap-3 rounded-[20px] border bg-white px-5 py-3 text-left transition-colors hover:bg-gray-50/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 dark:bg-navy-800 dark:hover:bg-white/[0.03] ${barBorderClass}`}
      >
        <span className="inline-flex flex-wrap items-center gap-2.5">
          <span className="inline-flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-brand-500/10 text-brand-500">
            <MdBolt className="h-4 w-4" />
          </span>
          <span className="text-sm font-bold text-navy-700 dark:text-white">{title}</span>
          {equivalentTotal && (
            <span
              data-summary-equivalent-total="true"
              title={equivalentTotal.tooltip}
              className="inline-flex items-center gap-1 rounded-full border border-brand-500/25 bg-brand-500/10 px-2.5 py-0.5 text-xs font-medium text-brand-600 dark:border-brand-400/30 dark:bg-brand-500/15 dark:text-brand-300"
            >
              <span className="opacity-85">{equivalentTotal.label}</span>
              <span className="font-semibold tabular-nums">{equivalentTotal.value}</span>
            </span>
          )}
        </span>

        <span className="flex flex-wrap items-center gap-2">
          {summaries.map((item) => {
            const hasBuckets = Array.isArray(item.buckets) && item.buckets.length > 0;
            const valueText = formatQuotaSummaryValue(item.remaining, item.tone, pendingRefreshLabel);
            return (
              <span
                key={item.provider}
                data-summary-provider={item.provider}
                data-summary-tone={item.tone}
                className={`inline-flex flex-wrap items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs ${PILL_CLASS_BY_TONE[item.tone]}`}
              >
                {hasBuckets ? (
                  <>
                    <span className="font-medium">{item.label}</span>
                    {item.buckets!.map((bucket, idx) => (
                      <React.Fragment key={bucket.key}>
                        {idx > 0 && (
                          <span className="opacity-40" aria-hidden="true">
                            ·
                          </span>
                        )}
                        <span
                          data-summary-bucket={bucket.key}
                          data-summary-bucket-tone={bucket.tone}
                          className={`inline-flex items-center gap-1 ${BUCKET_TEXT_CLASS_BY_TONE[bucket.tone]}`}
                        >
                          <span
                            className={`h-2 w-2 flex-shrink-0 rounded-full ${DOT_CLASS_BY_TONE[bucket.tone]}`}
                            aria-hidden="true"
                          />
                          <span className="opacity-80">{bucket.label}</span>
                          <span className="font-semibold tabular-nums">
                            {formatQuotaSummaryValue(bucket.remaining, bucket.tone, pendingRefreshLabel)}
                          </span>
                        </span>
                      </React.Fragment>
                    ))}
                  </>
                ) : (
                  <>
                    <span className={`h-2 w-2 flex-shrink-0 rounded-full ${DOT_CLASS_BY_TONE[item.tone]}`} aria-hidden="true" />
                    <span>{item.label}</span>
                    <span className="font-semibold tabular-nums">{valueText}</span>
                  </>
                )}
                {item.equivalentLabel && (
                  <>
                    <span className="opacity-40" aria-hidden="true">
                      ·
                    </span>
                    <span
                      data-summary-provider-equivalent={item.provider}
                      className="font-medium opacity-85 tabular-nums"
                    >
                      {item.equivalentLabel}
                    </span>
                  </>
                )}
                {item.accountCount > 1 && <span className="text-[11px] opacity-70">+{item.accountCount - 1}</span>}
              </span>
            );
          })}
        </span>

        <span className="ml-auto inline-flex items-center gap-1 text-xs font-medium text-gray-600 dark:text-gray-300">
          <span>{expanded ? collapseLabel : expandLabel}</span>
          <MdExpandMore
            className={`h-4 w-4 transition-transform duration-200 ${expanded ? "rotate-180" : ""}`}
            aria-hidden="true"
          />
        </span>
      </button>

      <div id={panelId} hidden={!expanded} className={expanded ? "mt-4" : "hidden"} data-quota-panel="true">
        {children}
      </div>
    </section>
  );
}
