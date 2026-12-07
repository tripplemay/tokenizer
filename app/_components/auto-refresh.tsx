"use client";

import { useEffect, useRef, useTransition } from "react";
import { useRouter } from "next/navigation";

// The dashboard is a server-rendered snapshot with no client data store.
// `router.refresh()` re-runs the server components in place (preserving client
// UI state like ApexCharts bar/line toggles).
const DEFAULT_INTERVAL_MS = 30_000;
const DEFAULT_VISIBILITY_COOLDOWN_MS = 3_000;
const DEFAULT_VERSION_POLL_MS = 15_000;
const MAX_VERSION_BACKOFF_MS = 60_000;

type AutoRefreshState = {
  lastRefreshAt: number;
  knownVersion: string | null;
  didMountVersionCheck: boolean;
};

/**
 * Headless component keeping SSR dashboards fresh with minimal DB overhead:
 * - Serialized `router.refresh()` via `useTransition` (never overlaps slow RSCs)
 * - Short visibility cooldown (`visibilityCooldownMs`, default 3s) decoupled from fallback interval
 * - Optional lightweight 0-DB `versionUrl` probe (`versionPollMs`, default 15s) that refreshes
 *   immediately whenever server mutations bump the tenant's epoch
 * - `pageshow` listener to recover cleanly from browser bfcache restores
 */
export function AutoRefresh({
  intervalMs = DEFAULT_INTERVAL_MS,
  visibilityCooldownMs,
  versionUrl,
  initialVersion,
  versionPollMs = DEFAULT_VERSION_POLL_MS
}: {
  intervalMs?: number;
  visibilityCooldownMs?: number;
  versionUrl?: string;
  initialVersion?: string | null;
  versionPollMs?: number;
}) {
  const router = useRouter();
  const [refreshing, startTransition] = useTransition();
  const stateRef = useRef<AutoRefreshState>({
    lastRefreshAt: Date.now(),
    knownVersion: initialVersion ?? null,
    didMountVersionCheck: false
  });

  useEffect(() => {
    if (initialVersion !== undefined) {
      stateRef.current.knownVersion = initialVersion;
    }

    const effectiveCooldownMs = visibilityCooldownMs ?? Math.min(intervalMs, DEFAULT_VISIBILITY_COOLDOWN_MS);
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let versionTimer: ReturnType<typeof setTimeout> | null = null;
    let versionController: AbortController | null = null;
    let consecutiveFailures = 0;

    const stopFallbackTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const stopVersionTimer = () => {
      if (versionTimer !== null) {
        clearTimeout(versionTimer);
        versionTimer = null;
      }
    };

    const abortVersionProbe = () => {
      if (versionController) {
        versionController.abort();
        versionController = null;
      }
    };

    const isOffline = () => typeof navigator !== "undefined" && navigator.onLine === false;

    const refresh = () => {
      stopFallbackTimer();
      stopVersionTimer();
      abortVersionProbe();
      if (document.visibilityState !== "visible" || refreshing || isOffline()) return;
      stateRef.current.lastRefreshAt = Date.now();
      startTransition(() => router.refresh());
    };

    const scheduleFallbackAfter = (delayMs: number) => {
      if (!active) return;
      if (timer === null && !refreshing) {
        timer = setTimeout(refresh, Math.max(0, delayMs));
      }
    };

    const nextVersionDelayMs = () =>
      Math.min(MAX_VERSION_BACKOFF_MS, versionPollMs * 2 ** Math.min(4, consecutiveFailures));

    const scheduleVersionPoll = (delayMs: number) => {
      stopVersionTimer();
      if (!active || !versionUrl || refreshing) return;
      if (document.visibilityState !== "visible") return;
      versionTimer = setTimeout(() => {
        void checkVersion();
      }, Math.max(0, delayMs));
    };

    const checkVersion = async () => {
      stopVersionTimer();
      if (!active || !versionUrl || refreshing) return;
      if (document.visibilityState !== "visible") return;
      if (isOffline()) return;
      if (typeof fetch !== "function") return;

      abortVersionProbe();
      const controller = new AbortController();
      versionController = controller;
      let triggeredRefresh = false;

      try {
        const res = await fetch(versionUrl, {
          cache: "no-store",
          credentials: "same-origin",
          signal: controller.signal
        });
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as { version?: unknown };
        consecutiveFailures = 0;
        if (!active) return;
        if (typeof body.version === "string") {
          if (stateRef.current.knownVersion !== null && body.version !== stateRef.current.knownVersion) {
            stateRef.current.knownVersion = body.version;
            triggeredRefresh = true;
            refresh();
            return;
          }
          if (stateRef.current.knownVersion === null) {
            stateRef.current.knownVersion = body.version;
          }
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        consecutiveFailures += 1;
      } finally {
        if (versionController === controller) versionController = null;
        if (active && !triggeredRefresh && document.visibilityState === "visible") {
          scheduleVersionPoll(nextVersionDelayMs());
        }
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        const elapsed = Date.now() - stateRef.current.lastRefreshAt;
        if (elapsed >= intervalMs) {
          refresh();
        } else if (elapsed >= effectiveCooldownMs) {
          if (versionUrl) {
            scheduleFallbackAfter(intervalMs - elapsed);
            void checkVersion();
          } else {
            refresh();
          }
        } else {
          scheduleFallbackAfter(intervalMs - elapsed);
          if (versionUrl) scheduleVersionPoll(versionPollMs);
        }
      } else {
        stopFallbackTimer();
        stopVersionTimer();
        abortVersionProbe();
      }
    };

    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted && document.visibilityState === "visible") {
        refresh();
      }
    };

    const onOnline = () => {
      if (!active || document.visibilityState !== "visible") return;
      consecutiveFailures = 0;
      if (versionUrl) {
        void checkVersion();
      } else {
        refresh();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    if (typeof window !== "undefined") {
      window.addEventListener("pageshow", onPageShow as EventListener);
      window.addEventListener("online", onOnline);
    }

    if (document.visibilityState === "visible") {
      scheduleFallbackAfter(intervalMs);
      if (versionUrl) {
        if (!stateRef.current.didMountVersionCheck) {
          stateRef.current.didMountVersionCheck = true;
          void checkVersion();
        } else {
          scheduleVersionPoll(versionPollMs);
        }
      }
    }

    return () => {
      active = false;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (typeof window !== "undefined") {
        window.removeEventListener("pageshow", onPageShow as EventListener);
        window.removeEventListener("online", onOnline);
      }
      stopFallbackTimer();
      stopVersionTimer();
      abortVersionProbe();
    };
  }, [router, intervalMs, visibilityCooldownMs, versionUrl, initialVersion, versionPollMs, refreshing, startTransition]);

  return null;
}
