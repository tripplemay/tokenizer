import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  updateMany: vi.fn()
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
  isValidIanaTimezone,
  resolveTimezone,
  updateUserTimezoneIfValid
} from "@/server/timezone";

describe("isValidIanaTimezone", () => {
  it("accepts well-known IANA names", () => {
    expect(isValidIanaTimezone("Asia/Shanghai")).toBe(true);
    expect(isValidIanaTimezone("America/Los_Angeles")).toBe(true);
    expect(isValidIanaTimezone("Europe/London")).toBe(true);
    expect(isValidIanaTimezone("UTC")).toBe(true);
  });

  it("rejects empty / nullish / non-string", () => {
    expect(isValidIanaTimezone("")).toBe(false);
    expect(isValidIanaTimezone(null)).toBe(false);
    expect(isValidIanaTimezone(undefined)).toBe(false);
    expect(isValidIanaTimezone(123)).toBe(false);
    expect(isValidIanaTimezone({})).toBe(false);
  });

  it("rejects overlong strings (potential injection vector)", () => {
    expect(isValidIanaTimezone("a".repeat(65))).toBe(false);
    expect(isValidIanaTimezone("a".repeat(64))).toBe(false);  // exactly the limit still rejected because not a real tz
  });

  it("rejects invalid IANA names", () => {
    expect(isValidIanaTimezone("Foo/Bar")).toBe(false);
    expect(isValidIanaTimezone("Not_A_Real_Zone")).toBe(false);
    expect(isValidIanaTimezone("'; DROP TABLE \"User\"; --")).toBe(false);
  });
});

describe("resolveTimezone", () => {
  it("returns Asia/Shanghai fallback for null/undefined/empty", () => {
    expect(resolveTimezone(null)).toBe("Asia/Shanghai");
    expect(resolveTimezone(undefined)).toBe("Asia/Shanghai");
    expect(resolveTimezone("")).toBe("Asia/Shanghai");
  });

  it("passes through any non-empty value (validation is a separate concern)", () => {
    expect(resolveTimezone("America/Los_Angeles")).toBe("America/Los_Angeles");
    expect(resolveTimezone("UTC")).toBe("UTC");
  });
});

describe("getStoredUserTimezone & updateUserTimezoneIfValid (F-14)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findUnique.mockResolvedValue({ timezone: null });
    mocks.updateMany.mockResolvedValue({ count: 0 });
  });

  it("returns raw stored nullable timezone instead of masking null with default", async () => {
    mocks.findUnique.mockResolvedValueOnce({ timezone: null });
    expect(await getStoredUserTimezone("user-null")).toBeNull();

    mocks.findUnique.mockResolvedValueOnce({ timezone: "Asia/Tokyo" });
    expect(await getStoredUserTimezone("user-tokyo")).toBe("Asia/Tokyo");
  });

  it("uses conditional updateMany so matching timezones produce 0 PostgreSQL row writes", async () => {
    await updateUserTimezoneIfValid("user-1", "Asia/Shanghai");
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: {
        id: "user-1",
        OR: [{ timezone: null }, { timezone: { not: "Asia/Shanghai" } }]
      },
      data: { timezone: "Asia/Shanghai" }
    });
  });

  it("skips DB entirely when timezone is invalid", async () => {
    await updateUserTimezoneIfValid("user-1", "Foo/Bar");
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });
});
