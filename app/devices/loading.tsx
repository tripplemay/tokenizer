import React from "react";

export default function DevicesLoading() {
  return (
    <div className="space-y-5">
      <div className="h-20 animate-pulse rounded-2xl border border-gray-200 bg-white dark:border-white/10 dark:bg-navy-800" />
      <div className="h-32 animate-pulse rounded-2xl border border-gray-200 bg-white dark:border-white/10 dark:bg-navy-800" />
      <div className="h-72 animate-pulse rounded-2xl border border-gray-200 bg-white dark:border-white/10 dark:bg-navy-800" />
      <div className="space-y-3 rounded-2xl border border-gray-200 bg-white p-6 dark:border-white/10 dark:bg-navy-800">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="h-8 animate-pulse rounded bg-gray-100 dark:bg-white/5" />
        ))}
      </div>
    </div>
  );
}
