"use client";

import { useEffect, useRef, useTransition } from "react";
import { useRouter } from "next/navigation";

// The dashboard is a fully server-rendered snapshot with no client data layer,
// so without this it never updates until the user reloads. `router.refresh()`
// re-runs the server components in place (preserving client UI state like the
// chart bar/line toggle).
const DEFAULT_INTERVAL_MS = 30_000;

/**
 * Headless component: periodically re-fetches the current route's server
 * components. Only refreshes while the tab is visible — a backgrounded tab
 * stops polling entirely and applies an `intervalMs` cooldown when it becomes
 * visible again so rapid tab switches don't trigger redundant refreshes.
 */
export function AutoRefresh({ intervalMs = DEFAULT_INTERVAL_MS }: { intervalMs?: number }) {
  const router = useRouter();
  const [refreshing, startTransition] = useTransition();
  const lastRefreshAtRef = useRef<number>(Date.now());

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;

    const stop = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const refresh = () => {
      timer = null;
      if (document.visibilityState !== "visible" || refreshing) return;
      lastRefreshAtRef.current = Date.now();
      startTransition(() => router.refresh());
    };

    const scheduleAfter = (delayMs: number) => {
      if (timer === null && !refreshing) {
        timer = setTimeout(refresh, Math.max(0, delayMs));
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        const elapsed = Date.now() - lastRefreshAtRef.current;
        if (elapsed >= intervalMs) {
          refresh(); // catch up on whatever changed while hidden
        } else {
          scheduleAfter(intervalMs - elapsed);
        }
      } else {
        stop();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    if (document.visibilityState === "visible") scheduleAfter(intervalMs);

    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      stop();
    };
  }, [router, intervalMs, refreshing, startTransition]);

  return null;
}
