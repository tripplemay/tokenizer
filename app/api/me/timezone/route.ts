import { NextResponse } from "next/server";
import { auth } from "@/auth";
import {
  getUserTimezone,
  getUserTimezonePreference,
  readUserTimezonePreferenceUncached,
  updateUserTimezoneIfValid
} from "@/server/timezone";
import { invalidateUserTimezoneCache } from "@/server/fresh-cache";
import {
  buildTimezoneCookieHeader,
  isTimezoneMode,
  normalizeIanaTimezone
} from "@/shared/timezone";

export const dynamic = "force-dynamic";

function applyTimezoneCookies(response: NextResponse, timezone: string, mode: "auto" | "manual") {
  for (const header of buildTimezoneCookieHeader(timezone, mode)) {
    response.headers.append("Set-Cookie", header);
  }
  return response;
}

export async function GET() {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const [pref, effectiveTimezone] = await Promise.all([
    getUserTimezonePreference(session.user.id),
    getUserTimezone(session.user.id)
  ]);
  return NextResponse.json({
    timezone: effectiveTimezone,
    storedTimezone: pref.timezone,
    mode: pref.mode
  });
}

// Browser TimezoneReporter (auto, omitting `mode`) and TimezoneSwitcher (explicit
// `mode: "auto" | "manual"`) PATCH this endpoint. Automatic desktop reports never
// overwrite a user's manually pinned timezone.
export async function PATCH(request: Request) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const body = await request.json().catch(() => null);
  const canonical = normalizeIanaTimezone(body?.timezone);
  if (!canonical) {
    return NextResponse.json({ error: "invalid_timezone" }, { status: 400 });
  }
  const hasMode = body !== null && typeof body === "object" && "mode" in body && body.mode !== undefined;
  if (hasMode && !isTimezoneMode(body.mode)) {
    return NextResponse.json({ error: "invalid_mode" }, { status: 400 });
  }
  const explicitMode = hasMode ? (body.mode as "auto" | "manual") : undefined;

  if (explicitMode === undefined) {
    const current = await getUserTimezonePreference(session.user.id);
    if (current.mode === "manual" && current.timezone) {
      return applyTimezoneCookies(
        NextResponse.json({ ok: true, timezone: current.timezone, mode: "manual", ignored: true }),
        current.timezone,
        "manual"
      );
    }
  }

  const result = await updateUserTimezoneIfValid(
    session.user.id,
    canonical,
    explicitMode ? { mode: explicitMode } : undefined
  );

  // Close TOCTOU window: if another tab pinned manual mode between read and updateMany,
  // re-read uncached DB state so response and cookies reflect the authoritative manual zone.
  if (explicitMode === undefined && !result.updated) {
    const latest = await readUserTimezonePreferenceUncached(session.user.id);
    if (latest.mode === "manual" && latest.timezone) {
      invalidateUserTimezoneCache(session.user.id);
      return applyTimezoneCookies(
        NextResponse.json({ ok: true, timezone: latest.timezone, mode: "manual", ignored: true }),
        latest.timezone,
        "manual"
      );
    }
  }

  const finalMode = explicitMode ?? "auto";
  return applyTimezoneCookies(
    NextResponse.json({ ok: true, timezone: canonical, mode: finalMode }),
    canonical,
    finalMode
  );
}
