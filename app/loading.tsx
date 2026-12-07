import React from "react";

export default function DashboardLoading() {
  return (
    <div className="space-y-6">
      <div className="h-20 animate-pulse rounded-2xl border border-gray-200 bg-white dark:border-white/10 dark:bg-navy-800" />
      <div className="grid grid-cols-12 gap-5">
        {Array.from({ length: 4 }).map((_, i) => (
          <div
            key={i}
            className="col-span-6 h-20 animate-pulse rounded-2xl border border-gray-200 bg-white dark:border-white/10 dark:bg-navy-800 lg:col-span-3"
          />
        ))}
      </div>
      <div className="grid grid-cols-12 gap-5">
        {Array.from({ length: 3 }).map((_, i) => (
          <div
            key={i}
            className="col-span-12 h-44 animate-pulse rounded-2xl border border-gray-200 bg-white dark:border-white/10 dark:bg-navy-800 lg:col-span-4"
          />
        ))}
      </div>
      <div className="h-72 animate-pulse rounded-2xl border border-gray-200 bg-white dark:border-white/10 dark:bg-navy-800" />
    </div>
  );
}
