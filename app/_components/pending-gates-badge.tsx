"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import React, { useEffect, useState } from "react";

/** 与 /harness 页 AutoRefresh 同拍（BL-GATE-INBOX F001，测试断言此常量） */
export const PENDING_GATES_POLL_MS = 30_000;
export const PENDING_GATES_MAX_BACKOFF_MS = 120_000;
export const PENDING_GATES_SYNC_EVENT = "tokenizer:pending-gates-sync";

/** 失败指数退避（30s -> 60s -> 120s 上限），成功响应后归零。 */
export function nextPendingGatesDelayMs(consecutiveFailures: number): number {
  const exponent = Math.max(0, Math.floor(consecutiveFailures));
  return Math.min(PENDING_GATES_MAX_BACKOFF_MS, PENDING_GATES_POLL_MS * 2 ** exponent);
}

/** 徽章渲染判定：n>0 才渲染；加载失败按 0 处理（fail-quiet，不打扰导航） */
export function shouldRenderPendingBadge(pending: number | null): pending is number {
  return typeof pending === "number" && pending > 0;
}

/**
 * `/harness` 页面服务端渲染时直接把权威 pendingCount 同步给导航栏徽章，
 * 避免与页面的 30s AutoRefresh 重复发起 `/api/harness/gates/pending-count` 轮询。
 */
export function PendingGatesSync({ count }: { count: number }) {
  useEffect(() => {
    window.dispatchEvent(new CustomEvent(PENDING_GATES_SYNC_EVENT, { detail: { count } }));
  }, [count]);

  return null;
}

export function PendingGatesBadge() {
  const pathname = usePathname();
  const isHarnessPage = pathname === "/harness";
  const [pending, setPending] = useState<number | null>(null);

  useEffect(() => {
    const onSync = (event: Event) => {
      const detail = (event as CustomEvent<{ count?: unknown }>).detail;
      if (typeof detail?.count === "number" && Number.isFinite(detail.count)) {
        setPending(detail.count);
      }
    };
    window.addEventListener(PENDING_GATES_SYNC_EVENT, onSync);

    // `/harness` 页已通过 SSR + AutoRefresh 同步精确 pendingCount，跳过重复轮询。
    if (isHarnessPage) {
      return () => {
        window.removeEventListener(PENDING_GATES_SYNC_EVENT, onSync);
      };
    }

    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;
    let consecutiveFailures = 0;
    let lastAttemptAt = 0;

    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const abortInFlight = () => {
      if (controller) {
        controller.abort();
        controller = null;
      }
    };

    const scheduleNext = (delayMs: number) => {
      clearTimer();
      if (!active) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      timer = setTimeout(() => {
        void load();
      }, Math.max(0, delayMs));
    };

    const load = async () => {
      clearTimer();
      if (!active) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;

      abortInFlight();
      const nextController = new AbortController();
      controller = nextController;
      lastAttemptAt = Date.now();

      try {
        const response = await fetch("/api/harness/gates/pending-count", {
          cache: "no-store",
          signal: nextController.signal
        });
        if (!response.ok) throw new Error(String(response.status));
        const body = (await response.json()) as { pending?: unknown };
        consecutiveFailures = 0;
        if (active) setPending(typeof body.pending === "number" ? body.pending : null);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        consecutiveFailures += 1;
        if (active) setPending(null);
      } finally {
        if (controller === nextController) controller = null;
        if (active && (typeof document === "undefined" || document.visibilityState !== "hidden")) {
          scheduleNext(nextPendingGatesDelayMs(consecutiveFailures));
        }
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        const delayMs = nextPendingGatesDelayMs(consecutiveFailures);
        const elapsed = Date.now() - lastAttemptAt;
        if (lastAttemptAt === 0 || elapsed >= delayMs) {
          void load();
        } else {
          scheduleNext(delayMs - elapsed);
        }
      } else {
        clearTimer();
        abortInFlight();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    if (typeof document === "undefined" || document.visibilityState === "visible") {
      void load();
    }

    return () => {
      active = false;
      window.removeEventListener(PENDING_GATES_SYNC_EVENT, onSync);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      clearTimer();
      abortInFlight();
    };
  }, [isHarnessPage]);

  if (!shouldRenderPendingBadge(pending)) return null;
  return (
    <Link
      href="/harness"
      aria-label={`${pending} pending gate approvals`}
      className="flex h-6 min-w-6 items-center justify-center rounded-full bg-red-500 px-1.5 text-xs font-bold text-white hover:bg-red-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500"
    >
      {pending > 99 ? "99+" : pending}
    </Link>
  );
}
