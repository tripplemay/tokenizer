"use client";

import React, { useEffect, useRef, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";

export const NAVIGATION_START_EVENT = "tokenizer:navigation-start";

export function isInternalNavigationTarget(anchor: HTMLAnchorElement, currentHref: string): boolean {
  if (!anchor.href) return false;
  if (anchor.target && anchor.target !== "_self") return false;
  if (anchor.hasAttribute("download")) return false;
  try {
    const nextUrl = new URL(anchor.href, currentHref);
    const curUrl = new URL(currentHref);
    if (nextUrl.origin !== curUrl.origin) return false;
    if (nextUrl.pathname === curUrl.pathname && nextUrl.search === curUrl.search) return false;
    return true;
  } catch {
    return false;
  }
}

export function NavigationProgress() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const routeKey = `${pathname ?? ""}?${searchParams?.toString() ?? ""}`;

  const [active, setActive] = useState(false);
  const [progress, setProgress] = useState(0);
  const timersRef = useRef<{ safety: ReturnType<typeof setTimeout> | null; trickle: ReturnType<typeof setInterval> | null; done: ReturnType<typeof setTimeout> | null }>({
    safety: null,
    trickle: null,
    done: null
  });

  const clearAllTimers = () => {
    const t = timersRef.current;
    if (t.safety !== null) {
      clearTimeout(t.safety);
      t.safety = null;
    }
    if (t.trickle !== null) {
      clearInterval(t.trickle);
      t.trickle = null;
    }
    if (t.done !== null) {
      clearTimeout(t.done);
      t.done = null;
    }
  };

  useEffect(() => {
    const start = () => {
      clearAllTimers();
      setActive(true);
      setProgress(22);
      timersRef.current.trickle = setInterval(() => {
        setProgress((prev) => (prev >= 88 ? prev : Math.min(88, prev + (90 - prev) * 0.22)));
      }, 220);
      timersRef.current.safety = setTimeout(() => {
        clearAllTimers();
        setActive(false);
        setProgress(0);
      }, 15_000);
    };

    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest("a");
      if (!(anchor instanceof HTMLAnchorElement)) return;
      if (!isInternalNavigationTarget(anchor, window.location.href)) return;
      start();
    };

    document.addEventListener("click", onClick, true);
    window.addEventListener(NAVIGATION_START_EVENT, start);
    return () => {
      document.removeEventListener("click", onClick, true);
      window.removeEventListener(NAVIGATION_START_EVENT, start);
      clearAllTimers();
    };
  }, []);

  useEffect(() => {
    if (!active) return;
    clearAllTimers();
    setProgress(100);
    timersRef.current.done = setTimeout(() => {
      setActive(false);
      setProgress(0);
    }, 180);
    // Intentionally trigger completion only when routeKey changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeKey]);

  if (!active && progress === 0) return null;

  return (
    <div
      aria-hidden="true"
      data-testid="navigation-progress"
      className="pointer-events-none fixed left-0 right-0 top-0 z-[100] h-0.5 bg-transparent"
    >
      <div
        className="h-full bg-brand-500 shadow-[0_0_8px_rgba(67,24,255,0.65)] transition-all duration-200 ease-out"
        style={{ width: `${progress}%` }}
      />
    </div>
  );
}
