"use client";

import React, { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { formatDateTimeSeconds, formatRelativeTime } from "@/shared/format";
import { subscribeSharedStatusClock } from "./client-status-badge";

/**
 * Renders server-computed `initialText` cleanly on first render (no hydration
 * mismatch), then updates relative timestamps via the shared visibility-aware
 * 30s clock and exposes exact second-level timestamp in the `title` tooltip.
 */
export function ClientRelativeTime({
  iso,
  initialText,
  tz,
  className
}: {
  iso: string | null | undefined;
  initialText: string;
  tz: string;
  className?: string;
}) {
  const t = useTranslations();
  const [text, setText] = useState(initialText);

  useEffect(() => {
    setText(initialText);
    if (!iso) return;
    const tRelative = t as (key: string, values?: Record<string, string | number>) => string;
    const sync = () => {
      setText(formatRelativeTime(iso, tRelative, tz));
    };
    sync();
    return subscribeSharedStatusClock(sync);
  }, [iso, initialText, t, tz]);

  const title = iso ? formatDateTimeSeconds(iso, tz) : undefined;
  return (
    <span className={className} title={title}>
      {text}
    </span>
  );
}
