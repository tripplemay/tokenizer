import { cache } from "react";
import { prisma } from "./db";

const DEFAULT_TIMEZONE = "Asia/Shanghai";
const MAX_TZ_LENGTH = 64;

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

// React 19 cache() — dedups within a single render so RootLayout + page
// share one read. Returns the raw DB field (null if unset) so TimezoneReporter
// can still detect an uninitialized timezone even for users in Asia/Shanghai.
export const getStoredUserTimezone = cache(async (userId: string): Promise<string | null> => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { timezone: true },
  });
  return user?.timezone ?? null;
});

// React 19 cache() — dedups within a single render so multiple
// aggregation calls in one page don't each re-query User.timezone.
// NOT wrapped in unstable_cache: we want a fresh read on every page
// request so a recent tz update (from CLI sync or browser PATCH) is
// reflected immediately.
export const getUserTimezone = cache(async (userId: string): Promise<string> => {
  const stored = await getStoredUserTimezone(userId);
  return resolveTimezone(stored);
});

// Best-effort compare-and-update — silently ignores invalid tz and avoids
// dead-tuple / WAL churn on PostgreSQL when User.timezone already matches.
export async function updateUserTimezoneIfValid(userId: string, tz: unknown): Promise<void> {
  if (!isValidIanaTimezone(tz)) return;
  await prisma.user.updateMany({
    where: {
      id: userId,
      OR: [{ timezone: null }, { timezone: { not: tz } }],
    },
    data: { timezone: tz },
  });
}
