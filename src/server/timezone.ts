import { cache } from "react";
import { prisma } from "./db";
import { CACHE_TAGS, invalidateUserTimezoneCache, withFreshCache } from "./fresh-cache";

const DEFAULT_TIMEZONE = "Asia/Shanghai";
const MAX_TZ_LENGTH = 64;
const TIMEZONE_CACHE_TTL_MS = 300_000;

export function isValidIanaTimezone(tz: unknown): tz is string {
  if (typeof tz !== "string" || tz.length === 0 || tz.length > MAX_TZ_LENGTH) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function resolveTimezone(userTz: string | null | undefined): string {
  return userTz && userTz.length > 0 ? userTz : DEFAULT_TIMEZONE;
}

// React 19 cache() + 300s write-through fresh cache — avoids a serial User DB
// round-trip on every page navigation while reflecting CLI sync / PATCH immediately.
export const getStoredUserTimezone = cache(async (userId: string): Promise<string | null> =>
  withFreshCache({
    key: `user:timezone:${userId}`,
    ttlMs: TIMEZONE_CACHE_TTL_MS,
    tags: [CACHE_TAGS.timezone(userId)],
    compute: async () => {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { timezone: true }
      });
      return user?.timezone ?? null;
    }
  })
);

export const getUserTimezone = cache(async (userId: string): Promise<string> => {
  const stored = await getStoredUserTimezone(userId);
  return resolveTimezone(stored);
});

// Best-effort compare-and-update — silently ignores invalid tz and avoids
// dead-tuple / WAL churn on PostgreSQL when User.timezone already matches.
export async function updateUserTimezoneIfValid(userId: string, tz: unknown): Promise<void> {
  if (!isValidIanaTimezone(tz)) return;
  const updated = await prisma.user.updateMany({
    where: {
      id: userId,
      OR: [{ timezone: null }, { timezone: { not: tz } }]
    },
    data: { timezone: tz }
  });
  if (!updated || updated.count > 0) {
    invalidateUserTimezoneCache(userId);
  }
}
