"use client";

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import {
  DEFAULT_TIMEZONE,
  detectDesktopTimezone,
  normalizeIanaTimezone,
  type TimezoneMode
} from "@/shared/timezone";

export type TimezoneContextValue = {
  timezone: string;
  mode: TimezoneMode;
  desktopTimezone: string | null;
  setPreference: (timezone: string, mode: TimezoneMode) => void;
};

const DEFAULT_CONTEXT: TimezoneContextValue = {
  timezone: DEFAULT_TIMEZONE,
  mode: "auto",
  desktopTimezone: null,
  setPreference: () => {}
};

const TimezoneContext = createContext<TimezoneContextValue>(DEFAULT_CONTEXT);

export function TimezoneProvider({
  initialTimezone = DEFAULT_TIMEZONE,
  initialMode = "auto",
  children
}: {
  initialTimezone?: string | null;
  initialMode?: TimezoneMode;
  children: React.ReactNode;
}) {
  const normalizedInitial = normalizeIanaTimezone(initialTimezone) ?? DEFAULT_TIMEZONE;
  const [timezone, setTimezone] = useState<string>(normalizedInitial);
  const [mode, setMode] = useState<TimezoneMode>(initialMode);
  const [desktopTimezone, setDesktopTimezone] = useState<string | null>(null);

  useEffect(() => {
    setTimezone(normalizedInitial);
    setMode(initialMode);
  }, [normalizedInitial, initialMode]);

  useEffect(() => {
    setDesktopTimezone(detectDesktopTimezone());
  }, []);

  const setPreference = useCallback((nextTimezone: string, nextMode: TimezoneMode) => {
    const canonical = normalizeIanaTimezone(nextTimezone);
    if (!canonical) return;
    setTimezone(canonical);
    setMode(nextMode);
  }, []);

  const value = useMemo<TimezoneContextValue>(
    () => ({ timezone, mode, desktopTimezone, setPreference }),
    [timezone, mode, desktopTimezone, setPreference]
  );

  return <TimezoneContext.Provider value={value}>{children}</TimezoneContext.Provider>;
}

export function useTimezone(): TimezoneContextValue {
  return useContext(TimezoneContext);
}
