"use client";

import React, { useId, useState } from "react";
import { MdBolt, MdExpandMore } from "react-icons/md";
import type { ProviderQuotaSummary, QuotaSummaryTone } from "@/shared/quota-presentation";

export type SubscriptionSummaryItem = ProviderQuotaSummary & {
  label: string;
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
  children
}: {
  title: string;
  expandLabel: string;
  collapseLabel: string;
  pendingRefreshLabel: string;
  summaries: SubscriptionSummaryItem[];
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
        <span className="inline-flex items-center gap-2.5">
          <span className="inline-flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-brand-500/10 text-brand-500">
            <MdBolt className="h-4 w-4" />
          </span>
          <span className="text-sm font-bold text-navy-700 dark:text-white">{title}</span>
        </span>

        <span className="flex flex-wrap items-center gap-2">
          {summaries.map((item) => {
            const valueText =
              item.remaining != null
                ? `${item.remaining}%`
                : item.tone === "pending"
                  ? pendingRefreshLabel
                  : "—";
            return (
              <span
                key={item.provider}
                data-summary-provider={item.provider}
                data-summary-tone={item.tone}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs ${PILL_CLASS_BY_TONE[item.tone]}`}
              >
                <span className={`h-2 w-2 flex-shrink-0 rounded-full ${DOT_CLASS_BY_TONE[item.tone]}`} aria-hidden="true" />
                <span>{item.label}</span>
                <span className="font-semibold tabular-nums">{valueText}</span>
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
