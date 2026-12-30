"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import {
  buildTimezoneCookieHeader,
  normalizeIanaTimezone,
  type TimezoneMode
} from "@/shared/timezone";

export const REPORTED_TZ_STORAGE_KEY = "tokenizer.tz.reported";

function readReportedTimezone(): string | null {
  try {
    return window.sessionStorage.getItem(REPORTED_TZ_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function writeReportedTimezone(tz: string): void {
  try {
    window.sessionStorage.setItem(REPORTED_TZ_STORAGE_KEY, tz);
  } catch {
    // Ignore storage unavailability (private browsing / disabled storage).
  }
}

function writeTimezoneCookies(tz: string, mode: TimezoneMode): void {
  if (typeof document === "undefined") return;
  try {
    for (const header of buildTimezoneCookieHeader(tz, mode)) {
      document.cookie = header;
    }
  } catch {
    // Ignore cookie unavailability.
  }
}

// Automatically syncs the browser's desktop IANA timezone when `initialMode` is
// "auto". Never overwrites a user's manually pinned timezone (`initialMode === "manual"`).
export function TimezoneReporter({
  initialTimezone = null,
  initialMode = "auto"
}: {
  initialTimezone?: string | null;
  initialMode?: TimezoneMode;
}) {
  const router = useRouter();

  useEffect(() => {
    let cancelled = false;

    if (initialMode === "manual") {
      const pinned = normalizeIanaTimezone(initialTimezone);
      if (pinned) {
        writeTimezoneCookies(pinned, "manual");
      }
      return;
    }

    const rawTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const tz = normalizeIanaTimezone(rawTz);
    if (!tz) return;

    writeTimezoneCookies(tz, "auto");

    if (initialTimezone === tz) {
      writeReportedTimezone(tz);
      return;
    }
    if (normalizeIanaTimezone(initialTimezone) === tz) {
      writeReportedTimezone(tz);
      return;
    }
    if (readReportedTimezone() === tz) return;

    fetch("/api/me/timezone", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ timezone: tz }),
      credentials: "same-origin"
    })
      .then((res) => {
        if (res.ok) {
          writeReportedTimezone(tz);
          if (!cancelled) router.refresh();
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [initialTimezone, initialMode, router]);

  return null;
}
