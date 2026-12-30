"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { MdCheck, MdLaptop, MdPublic, MdSearch } from "react-icons/md";
import {
  buildTimezoneCookieHeader,
  formatUtcOffsetLabel,
  getTimezoneList,
  normalizeIanaTimezone,
  type TimezoneMode
} from "@/shared/timezone";
import { useTimezone } from "@/components/timezone-context";
import { writeReportedTimezone } from "../../app/_components/timezone-reporter";

function persistBrowserCookies(tz: string, mode: TimezoneMode) {
  if (typeof document === "undefined") return;
  for (const header of buildTimezoneCookieHeader(tz, mode)) {
    document.cookie = header;
  }
}

export function TimezoneSwitcher() {
  const router = useRouter();
  const t = useTranslations("timezoneSwitcher");
  const { timezone, mode, desktopTimezone, setPreference } = useTimezone();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const allTimezones = useMemo(
    () => getTimezoneList([timezone, desktopTimezone]),
    [timezone, desktopTimezone]
  );

  const filteredTimezones = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q
      ? allTimezones.filter(
          (tz) =>
            tz.toLowerCase().includes(q) ||
            formatUtcOffsetLabel(tz).toLowerCase().includes(q)
        )
      : allTimezones;
    return list.slice(0, 80);
  }, [allTimezones, query]);

  useEffect(() => {
    if (!open) return;
    searchInputRef.current?.focus();
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  async function applyTimezone(targetTz: string, targetMode: TimezoneMode) {
    const canonical = normalizeIanaTimezone(targetTz);
    if (!canonical || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/me/timezone", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ timezone: canonical, mode: targetMode }),
        credentials: "same-origin"
      });
      if (!res.ok) {
        setError(t("saveError"));
        return;
      }
      persistBrowserCookies(canonical, targetMode);
      writeReportedTimezone(canonical);
      setPreference(canonical, targetMode);
      setOpen(false);
      setQuery("");
      router.refresh();
    } catch {
      setError(t("saveError"));
    } finally {
      setBusy(false);
    }
  }

  const currentOffset = formatUtcOffsetLabel(timezone);
  const desktopOffset = desktopTimezone ? formatUtcOffsetLabel(desktopTimezone) : null;

  return (
    <div className="relative" ref={containerRef}>
      <button
        type="button"
        onClick={() => {
          setError(null);
          setOpen((prev) => !prev);
        }}
        aria-label={t("buttonAria", { tz: timezone })}
        aria-haspopup="menu"
        aria-expanded={open}
        title={`${timezone} (${currentOffset}) · ${mode === "auto" ? t("modeAuto") : t("modeManual")}`}
        className={`inline-flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-full px-2 py-1 text-xs font-bold transition hover:text-brand-500 ${
          mode === "manual" ? "text-brand-500" : "text-gray-600 dark:text-white"
        }`}
      >
        <MdPublic className="h-4 w-4 shrink-0" />
        <span>{currentOffset}</span>
      </button>

      {open ? (
        <div
          role="menu"
          className="absolute right-0 top-10 z-50 w-72 rounded-2xl border border-gray-200 bg-white p-2 shadow-xl dark:border-white/10 dark:bg-navy-800"
        >
          <div className="flex items-center justify-between gap-2 px-2 py-1.5">
            <span className="text-xs font-bold text-navy-700 dark:text-white">{t("title")}</span>
            <span
              className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                mode === "manual"
                  ? "bg-brand-50 text-brand-600 dark:bg-brand-500/20 dark:text-brand-300"
                  : "bg-gray-100 text-gray-600 dark:bg-white/10 dark:text-gray-300"
              }`}
            >
              {mode === "auto" ? t("modeAuto") : t("modeManual")}
            </span>
          </div>
          <p className="truncate px-2 pb-2 font-mono text-[11px] text-gray-500 dark:text-gray-400">
            {timezone} · {currentOffset}
          </p>

          {desktopTimezone ? (
            <button
              type="button"
              role="menuitem"
              disabled={busy}
              onClick={() => applyTimezone(desktopTimezone, "auto")}
              className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-xs transition hover:bg-gray-100 disabled:opacity-50 dark:hover:bg-white/5 ${
                mode === "auto"
                  ? "bg-brand-50/70 font-semibold text-brand-600 dark:bg-brand-500/15 dark:text-brand-300"
                  : "text-gray-700 dark:text-gray-200"
              }`}
            >
              <span className="flex min-w-0 items-center gap-2">
                <MdLaptop className="h-4 w-4 shrink-0" />
                <span className="min-w-0">
                  <span className="block">{t("followDesktop")}</span>
                  <span className="block truncate font-mono text-[11px] opacity-75">
                    {desktopTimezone} ({desktopOffset})
                  </span>
                </span>
              </span>
              {mode === "auto" ? <MdCheck className="h-4 w-4 shrink-0" /> : null}
            </button>
          ) : null}

          <div className="my-2 h-px bg-gray-100 dark:bg-white/10" />

          <div className="relative mb-1.5">
            <MdSearch className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-gray-400" />
            <input
              ref={searchInputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("searchPlaceholder")}
              aria-label={t("searchPlaceholder")}
              className="w-full rounded-lg border border-gray-200 bg-gray-50 py-1.5 pl-7 pr-2 text-xs text-navy-700 outline-none focus:border-brand-500 dark:border-white/10 dark:bg-navy-900 dark:text-white"
            />
          </div>

          {error ? (
            <p role="alert" className="px-2 pb-1.5 text-[11px] font-medium text-red-600 dark:text-red-400">
              {error}
            </p>
          ) : null}

          <ul className="max-h-60 overflow-y-auto py-0.5">
            {filteredTimezones.length === 0 ? (
              <li className="px-2.5 py-2 text-xs text-gray-500 dark:text-gray-400">{t("noMatches")}</li>
            ) : (
              filteredTimezones.map((tz) => {
                const active = mode === "manual" && timezone === tz;
                return (
                  <li key={tz}>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={busy}
                      onClick={() => applyTimezone(tz, "manual")}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition hover:bg-gray-100 disabled:opacity-50 dark:hover:bg-white/5 ${
                        active
                          ? "bg-brand-50/70 font-semibold text-brand-600 dark:bg-brand-500/15 dark:text-brand-300"
                          : "text-gray-700 dark:text-gray-200"
                      }`}
                    >
                      <span className="truncate font-mono">{tz}</span>
                      <span className="flex shrink-0 items-center gap-1 text-[11px] text-gray-400">
                        <span>{formatUtcOffsetLabel(tz)}</span>
                        {active ? <MdCheck className="h-3.5 w-3.5 text-brand-500" /> : null}
                      </span>
                    </button>
                  </li>
                );
              })
            )}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
