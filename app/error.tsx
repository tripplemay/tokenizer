"use client";

import React, { useEffect } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import Card from "@/components/card";

export function isLikelyNetworkError(error: Error | null | undefined): boolean {
  const msg = error?.message?.toLowerCase() ?? "";
  return (
    msg.includes("network") ||
    msg.includes("fetch") ||
    msg.includes("chunk") ||
    msg.includes("loading css") ||
    msg.includes("err_network_changed")
  );
}

export default function AppError({
  error,
  reset
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const router = useRouter();
  const t = useTranslations("errorBoundary");
  const networkError = isLikelyNetworkError(error);

  useEffect(() => {
    console.error("[app/error]", error);
  }, [error]);

  return (
    <div className="mx-auto flex min-h-[50vh] max-w-lg items-center justify-center px-4 py-12">
      <Card extra="w-full p-6 border border-gray-200 dark:border-white/10">
        <h2 className="text-lg font-bold text-navy-700 dark:text-white">{t("title")}</h2>
        <p className="mt-2 text-sm text-gray-600 dark:text-gray-300">
          {networkError ? t("networkHint") : t("genericHint")}
        </p>
        <div className="mt-5 flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => {
              router.refresh();
              reset();
            }}
            className="rounded-xl bg-brand-500 px-4 py-2 text-sm font-medium text-white transition hover:bg-brand-600"
          >
            {t("retry")}
          </button>
          <button
            type="button"
            onClick={() => {
              if (typeof window !== "undefined") window.location.reload();
            }}
            className="rounded-xl border border-gray-200 px-4 py-2 text-sm font-medium text-navy-700 transition hover:bg-gray-50 dark:border-white/10 dark:text-white dark:hover:bg-white/5"
          >
            {t("reload")}
          </button>
          <Link
            href="/"
            prefetch={false}
            className="ml-auto text-sm font-medium text-brand-500 hover:underline"
          >
            {t("backHome")}
          </Link>
        </div>
      </Card>
    </div>
  );
}
