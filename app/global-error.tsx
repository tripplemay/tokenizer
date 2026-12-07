"use client";

import React, { useEffect } from "react";

export default function GlobalError({
  error,
  reset
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("[app/global-error]", error);
  }, [error]);

  return (
    <html lang="zh-CN">
      <body className="flex min-h-screen items-center justify-center bg-[#f4f7fe] px-4 text-[#1b2559]">
        <div className="w-full max-w-md rounded-2xl border border-gray-200 bg-white p-6 shadow-xl">
          <h2 className="text-lg font-bold">页面暂时无法加载 / Unable to load page</h2>
          <p className="mt-2 text-sm text-gray-600">
            网络连接波动或应用更新导致加载中断。请重试或刷新浏览器页面。
          </p>
          <p className="mt-1 text-xs text-gray-500">
            A network interruption or temporary error occurred. Please retry or reload.
          </p>
          <div className="mt-5 flex flex-wrap gap-3">
            <button
              type="button"
              onClick={() => reset()}
              className="rounded-xl bg-[#4318FF] px-4 py-2 text-sm font-medium text-white hover:opacity-90"
            >
              重试 / Retry
            </button>
            <button
              type="button"
              onClick={() => {
                if (typeof window !== "undefined") window.location.reload();
              }}
              className="rounded-xl border border-gray-200 px-4 py-2 text-sm font-medium text-[#1b2559] hover:bg-gray-50"
            >
              刷新页面 / Reload
            </button>
          </div>
        </div>
      </body>
    </html>
  );
}
