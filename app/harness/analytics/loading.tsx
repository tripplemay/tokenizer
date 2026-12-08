import React from "react";

export default function HarnessAnalyticsLoading() {
  return (
    <div className="mt-3 flex flex-col gap-5">
      <div className="h-16 animate-pulse rounded-2xl border border-gray-200 bg-white dark:border-white/10 dark:bg-navy-800" />
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {Array.from({ length: 4 }).map((_, index) => (
          <div
            key={index}
            className="h-28 animate-pulse rounded-2xl border border-gray-200 bg-white dark:border-white/10 dark:bg-navy-800"
          />
        ))}
      </div>
      <div className="h-64 animate-pulse rounded-2xl border border-gray-200 bg-white dark:border-white/10 dark:bg-navy-800" />
    </div>
  );
}
