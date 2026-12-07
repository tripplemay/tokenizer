"use client";

import { useEffect } from "react";

const REPORTED_TZ_STORAGE_KEY = "tokenizer.tz.reported";

function readReportedTimezone(): string | null {
  try {
    return window.sessionStorage.getItem(REPORTED_TZ_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeReportedTimezone(tz: string): void {
  try {
    window.sessionStorage.setItem(REPORTED_TZ_STORAGE_KEY, tz);
  } catch {
    // Ignore storage unavailability (private browsing / disabled storage).
  }
}

// Reports the browser's IANA timezone to the server only when it differs from
// the persisted DB value and hasn't already been reported in this tab session.
export function TimezoneReporter({ initialTimezone = null }: { initialTimezone?: string | null }) {
  useEffect(() => {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!tz) return;
    if (initialTimezone === tz) {
      writeReportedTimezone(tz);
      return;
    }
    if (readReportedTimezone() === tz) return;

    fetch("/api/me/timezone", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ timezone: tz }),
      credentials: "same-origin",
    })
      .then((res) => {
        if (res.ok) writeReportedTimezone(tz);
      })
      .catch(() => {});
  }, [initialTimezone]);
  return null;
}
