"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { DEVICE_STATUS_COLOR, deviceStatusKey } from "@/shared/device-status";

// Recompute the badge on the client via a single shared visibility-aware clock
// so dashboards with many devices don't spawn N independent 30s intervals.
export const RECOMPUTE_INTERVAL_MS = 30_000;

const listeners = new Set<() => void>();
let intervalId: ReturnType<typeof setInterval> | null = null;
let visibilityAttached = false;

function notifyListeners() {
  for (const listener of listeners) listener();
}

function startSharedInterval() {
  if (intervalId !== null) return;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  intervalId = setInterval(notifyListeners, RECOMPUTE_INTERVAL_MS);
}

function stopSharedInterval() {
  if (intervalId !== null) {
    clearInterval(intervalId);
    intervalId = null;
  }
}

function onSharedVisibilityChange() {
  if (typeof document === "undefined") return;
  if (document.visibilityState === "visible") {
    notifyListeners();
    startSharedInterval();
  } else {
    stopSharedInterval();
  }
}

export function subscribeSharedStatusClock(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    startSharedInterval();
    if (typeof document !== "undefined" && !visibilityAttached) {
      document.addEventListener("visibilitychange", onSharedVisibilityChange);
      visibilityAttached = true;
    }
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stopSharedInterval();
      if (typeof document !== "undefined" && visibilityAttached) {
        document.removeEventListener("visibilitychange", onSharedVisibilityChange);
        visibilityAttached = false;
      }
    }
  };
}

/**
 * `initialNowMs` is computed on the server and used for the first render so the
 * server HTML and the initial client render agree (no hydration mismatch). A
 * mount effect then subscribes to the shared client clock.
 */
export function ClientStatusBadge({
  lastSeenAt,
  initialNowMs
}: {
  lastSeenAt: string | null;
  initialNowMs: number;
}) {
  const t = useTranslations();
  const [nowMs, setNowMs] = useState(initialNowMs);

  useEffect(() => {
    const syncClock = () => setNowMs(Date.now());
    syncClock(); // correct immediately on mount using the client's clock
    return subscribeSharedStatusClock(syncClock);
  }, []);

  const key = deviceStatusKey(lastSeenAt, nowMs);
  return (
    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${DEVICE_STATUS_COLOR[key]}`}>
      {t(`clientStatus.${key}`)}
    </span>
  );
}
