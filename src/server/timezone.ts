import { cache } from "react";
import { cookies } from "next/headers";
import {
  DEFAULT_TIMEZONE,
  TIMEZONE_COOKIE_NAME,
  isValidIanaTimezone,
  normalizeIanaTimezone,
  normalizeTimezoneMode,
  resolveTimezone,
  type TimezoneMode
} from "@/shared/timezone";
import { prisma } from "./db";
import { CACHE_TAGS, invalidateUserTimezoneCache, withFreshCache } from "./fresh-cache";

export { DEFAULT_TIMEZONE, isValidIanaTimezone, normalizeIanaTimezone, resolveTimezone };

const TIMEZONE_CACHE_TTL_MS = 300_000;

export type UserTimezonePreference = {
  timezone: string | null;
  mode: TimezoneMode;
};

async function readCookieTimezone(): Promise<string | null> {
  try {
    const store = await cookies();
    const raw = store.get(TIMEZONE_COOKIE_NAME)?.value;
    if (!raw) return null;
    try {
      return normalizeIanaTimezone(decodeURIComponent(raw)) ?? normalizeIanaTimezone(raw);
    } catch {
      return normalizeIanaTimezone(raw);
    }
  } catch {
    // Outside a Next.js request context (e.g. unit tests / background tasks).
    return null;
  }
}

export function resolveDisplayTimezone(input: {
  storedTimezone: string | null | undefined;
  mode: TimezoneMode;
  cookieTimezone?: string | null | undefined;
}): string {
  const stored = normalizeIanaTimezone(input.storedTimezone);
  if (input.mode === "manual" && stored) {
    return stored;
  }
  const fromCookie = normalizeIanaTimezone(input.cookieTimezone);
  if (fromCookie) {
    return fromCookie;
  }
  return stored ?? DEFAULT_TIMEZONE;
}

export async function readUserTimezonePreferenceUncached(
  userId: string
): Promise<UserTimezonePreference> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { timezone: true, timezoneMode: true }
  });
  return {
    timezone: normalizeIanaTimezone(user?.timezone ?? null),
    mode: normalizeTimezoneMode(user?.timezoneMode)
  };
}

// React 19 cache() + 300s write-through fresh cache — avoids a serial User DB
// round-trip on every page navigation while reflecting PATCH updates immediately.
export const getUserTimezonePreference = cache(
  async (userId: string): Promise<UserTimezonePreference> =>
    withFreshCache({
      key: `user:timezone:${userId}`,
      ttlMs: TIMEZONE_CACHE_TTL_MS,
      tags: [CACHE_TAGS.timezone(userId)],
      compute: () => readUserTimezonePreferenceUncached(userId)
    })
);

export const getStoredUserTimezone = cache(async (userId: string): Promise<string | null> => {
  const pref = await getUserTimezonePreference(userId);
  return pref.timezone;
});

export const getUserTimezone = cache(async (userId: string): Promise<string> => {
  const [pref, cookieTimezone] = await Promise.all([
    getUserTimezonePreference(userId),
    readCookieTimezone()
  ]);
  return resolveDisplayTimezone({
    storedTimezone: pref.timezone,
    mode: pref.mode,
    cookieTimezone
  });
});

// Conditional compare-and-update that canonicalizes aliases, rejects raw offsets,
// and protects manual overrides from being overwritten by automatic desktop reports.
export async function updateUserTimezoneIfValid(
  userId: string,
  tz: unknown,
  options?: { mode?: TimezoneMode }
): Promise<{ updated: boolean; timezone: string | null }> {
  const canonical = normalizeIanaTimezone(tz);
  if (!canonical) return { updated: false, timezone: null };

  const targetMode = options?.mode;
  const where =
    targetMode !== undefined
      ? {
          id: userId,
          OR: [
            { timezone: null },
            { timezone: { not: canonical } },
            { timezoneMode: { not: targetMode } }
          ]
        }
      : {
          id: userId,
          timezoneMode: "auto",
          OR: [{ timezone: null }, { timezone: { not: canonical } }]
        };

  const data =
    targetMode !== undefined
      ? { timezone: canonical, timezoneMode: targetMode }
      : { timezone: canonical };

  const result = await prisma.user.updateMany({ where, data });
  const didUpdate = !result || result.count > 0;
  if (didUpdate) {
    invalidateUserTimezoneCache(userId);
  }
  return { updated: didUpdate, timezone: canonical };
}
