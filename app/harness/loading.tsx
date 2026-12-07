import React from "react";

export default function HarnessLoading() {
  return (
    <div className="mt-3 flex flex-col gap-5">
      <div className="h-28 animate-pulse rounded-2xl border border-gray-200 bg-white dark:border-white/10 dark:bg-navy-800" />
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {Array.from({ length: 3 }).map((_, i) => (
          <div
            key={i}
            className="h-56 animate-pulse rounded-2xl border border-gray-200 bg-white dark:border-white/10 dark:bg-navy-800"
          />
        ))}
      </div>
    </div>
  );
}
