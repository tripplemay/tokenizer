import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  updateMany: vi.fn(),
  cookies: vi.fn()
}));

vi.mock("next/headers", () => ({
  cookies: mocks.cookies
}));

vi.mock("@/server/db", () => ({
  prisma: {
    user: {
      findUnique: mocks.findUnique,
      updateMany: mocks.updateMany
    }
  }
}));

import {
  getStoredUserTimezone,
  getUserTimezone,
  getUserTimezonePreference,
  isValidIanaTimezone,
  resolveDisplayTimezone,
  resolveTimezone,
  updateUserTimezoneIfValid
} from "@/server/timezone";

describe("isValidIanaTimezone", () => {
  it("accepts well-known IANA names and legacy aliases", () => {
    expect(isValidIanaTimezone("Asia/Shanghai")).toBe(true);
    expect(isValidIanaTimezone("America/Los_Angeles")).toBe(true);
    expect(isValidIanaTimezone("Europe/London")).toBe(true);
    expect(isValidIanaTimezone("UTC")).toBe(true);
    expect(isValidIanaTimezone("Asia/Calcutta")).toBe(true);
  });

  it("rejects empty / nullish / non-string", () => {
    expect(isValidIanaTimezone("")).toBe(false);
    expect(isValidIanaTimezone(null)).toBe(false);
    expect(isValidIanaTimezone(undefined)).toBe(false);
    expect(isValidIanaTimezone(123)).toBe(false);
    expect(isValidIanaTimezone({})).toBe(false);
  });

  it("rejects raw offsets and POSIX Etc/GMT±N", () => {
    expect(isValidIanaTimezone("+08:00")).toBe(false);
    expect(isValidIanaTimezone("-05:00")).toBe(false);
    expect(isValidIanaTimezone("UTC+8")).toBe(false);
    expect(isValidIanaTimezone("Etc/GMT+8")).toBe(false);
  });

  it("rejects overlong strings (potential injection vector)", () => {
    expect(isValidIanaTimezone("a".repeat(65))).toBe(false);
    expect(isValidIanaTimezone("a".repeat(64))).toBe(false);
  });

  it("rejects invalid IANA names", () => {
    expect(isValidIanaTimezone("Foo/Bar")).toBe(false);
    expect(isValidIanaTimezone("Not_A_Real_Zone")).toBe(false);
    expect(isValidIanaTimezone("'; DROP TABLE \"User\"; --")).toBe(false);
  });
});

describe("resolveTimezone", () => {
  it("returns Asia/Shanghai fallback for null/undefined/empty/invalid", () => {
    expect(resolveTimezone(null)).toBe("Asia/Shanghai");
    expect(resolveTimezone(undefined)).toBe("Asia/Shanghai");
    expect(resolveTimezone("")).toBe("Asia/Shanghai");
    expect(resolveTimezone("+08:00")).toBe("Asia/Shanghai");
  });

  it("canonicalizes legacy aliases and preserves valid IANA names", () => {
    expect(resolveTimezone("America/Los_Angeles")).toBe("America/Los_Angeles");
    expect(resolveTimezone("Asia/Calcutta")).toBe("Asia/Kolkata");
    expect(resolveTimezone("UTC")).toBe("UTC");
  });
});

describe("resolveDisplayTimezone precedence", () => {
  it("manual mode always prefers stored DB timezone over cookie", () => {
    expect(
      resolveDisplayTimezone({
        storedTimezone: "Europe/London",
        mode: "manual",
        cookieTimezone: "America/Los_Angeles"
      })
    ).toBe("Europe/London");
  });

  it("auto mode prefers valid cookie, then stored DB timezone, then default", () => {
    expect(
      resolveDisplayTimezone({
        storedTimezone: "Asia/Tokyo",
        mode: "auto",
        cookieTimezone: "America/New_York"
      })
    ).toBe("America/New_York");
    expect(
      resolveDisplayTimezone({
        storedTimezone: "Asia/Calcutta",
        mode: "auto",
        cookieTimezone: "+08:00"
      })
    ).toBe("Asia/Kolkata");
    expect(
      resolveDisplayTimezone({
        storedTimezone: null,
        mode: "auto",
        cookieTimezone: null
      })
    ).toBe("Asia/Shanghai");
  });
});

describe("getStoredUserTimezone, getUserTimezone & updateUserTimezoneIfValid", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findUnique.mockResolvedValue({ timezone: null, timezoneMode: "auto" });
    mocks.updateMany.mockResolvedValue({ count: 0 });
    mocks.cookies.mockResolvedValue({ get: () => undefined });
  });

  it("returns raw stored nullable timezone instead of masking null with default", async () => {
    mocks.findUnique.mockResolvedValueOnce({ timezone: null, timezoneMode: "auto" });
    expect(await getStoredUserTimezone("user-null")).toBeNull();

    mocks.findUnique.mockResolvedValueOnce({ timezone: "Asia/Tokyo", timezoneMode: "manual" });
    expect(await getStoredUserTimezone("user-tokyo")).toBe("Asia/Tokyo");
  });

  it("returns normalized preference and respects manual mode even if cookie differs", async () => {
    mocks.findUnique.mockResolvedValueOnce({ timezone: "Europe/Paris", timezoneMode: "manual" });
    expect(await getUserTimezonePreference("user-manual")).toEqual({
      timezone: "Europe/Paris",
      mode: "manual"
    });
    mocks.findUnique.mockResolvedValueOnce({ timezone: "Europe/Paris", timezoneMode: "manual" });
    mocks.cookies.mockResolvedValueOnce({
      get: (name: string) => (name === "tokenizer_tz" ? { value: "America/Los_Angeles" } : undefined)
    });
    expect(await getUserTimezone("user-manual")).toBe("Europe/Paris");
  });

  it("uses cookie timezone in auto mode when cookie is valid", async () => {
    mocks.findUnique.mockResolvedValueOnce({ timezone: "Asia/Shanghai", timezoneMode: "auto" });
    mocks.cookies.mockResolvedValueOnce({
      get: (name: string) => (name === "tokenizer_tz" ? { value: "Asia%2FCalcutta" } : undefined)
    });
    expect(await getUserTimezone("user-auto")).toBe("Asia/Kolkata");
  });

  it("guards auto-sync updates against overwriting manual mode and canonicalizes aliases", async () => {
    await updateUserTimezoneIfValid("user-1", "Asia/Calcutta");
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: {
        id: "user-1",
        timezoneMode: "auto",
        OR: [{ timezone: null }, { timezone: { not: "Asia/Kolkata" } }]
      },
      data: { timezone: "Asia/Kolkata" }
    });
  });

  it("allows explicit mode switch to manual or back to auto", async () => {
    mocks.updateMany.mockResolvedValueOnce({ count: 1 });
    await updateUserTimezoneIfValid("user-1", "America/New_York", { mode: "manual" });
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: {
        id: "user-1",
        OR: [
          { timezone: null },
          { timezone: { not: "America/New_York" } },
          { timezoneMode: { not: "manual" } }
        ]
      },
      data: { timezone: "America/New_York", timezoneMode: "manual" }
    });

    mocks.updateMany.mockResolvedValueOnce({ count: 1 });
    await updateUserTimezoneIfValid("user-1", "Asia/Tokyo", { mode: "auto" });
    expect(mocks.updateMany).toHaveBeenLastCalledWith({
      where: {
        id: "user-1",
        OR: [
          { timezone: null },
          { timezone: { not: "Asia/Tokyo" } },
          { timezoneMode: { not: "auto" } }
        ]
      },
      data: { timezone: "Asia/Tokyo", timezoneMode: "auto" }
    });
  });

  it("skips DB entirely when timezone is invalid or raw offset", async () => {
    await updateUserTimezoneIfValid("user-1", "Foo/Bar");
    await updateUserTimezoneIfValid("user-1", "+08:00", { mode: "manual" });
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });
});
