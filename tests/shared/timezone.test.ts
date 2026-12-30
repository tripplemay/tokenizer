import { describe, expect, it } from "vitest";
import {
  buildTimezoneCookieHeader,
  formatUtcOffsetLabel,
  getTimezoneList,
  isValidIanaTimezone,
  normalizeIanaTimezone,
  normalizeToUtcIso,
  parseExplicitOffsetTimestamp,
  parseStrictUtcTimestamp,
  resolveTimezone,
  utcToWallClock,
  wallClockToUtc
} from "@/shared/timezone";

describe("normalizeIanaTimezone & aliases", () => {
  it("canonicalizes legacy ICU aliases case-insensitively", () => {
    expect(normalizeIanaTimezone("Asia/Calcutta")).toBe("Asia/Kolkata");
    expect(normalizeIanaTimezone("asia/calcutta")).toBe("Asia/Kolkata");
    expect(normalizeIanaTimezone("Asia/Saigon")).toBe("Asia/Ho_Chi_Minh");
    expect(normalizeIanaTimezone("Europe/Kiev")).toBe("Europe/Kyiv");
    expect(normalizeIanaTimezone("Etc/UTC")).toBe("UTC");
    expect(normalizeIanaTimezone("GMT")).toBe("UTC");
  });

  it("rejects numeric offsets, POSIX Etc/GMT±N, control chars (even leading/trailing), and invalid names", () => {
    expect(normalizeIanaTimezone("+08:00")).toBeNull();
    expect(normalizeIanaTimezone("-04:00")).toBeNull();
    expect(normalizeIanaTimezone("UTC+8")).toBeNull();
    expect(normalizeIanaTimezone("GMT-5")).toBeNull();
    expect(normalizeIanaTimezone("Etc/GMT+8")).toBeNull();
    expect(normalizeIanaTimezone("Etc/GMT+0")).toBeNull();
    expect(normalizeIanaTimezone("Asia/Shanghai\n")).toBeNull();
    expect(normalizeIanaTimezone("\tAsia/Shanghai")).toBeNull();
    expect(normalizeIanaTimezone("Asia/\u0000Shanghai")).toBeNull();
    expect(isValidIanaTimezone("Invalid/Zone")).toBe(false);
    expect(resolveTimezone("+08:00")).toBe("Asia/Shanghai");
  });
});

describe("strict UTC & explicit-offset timestamp parsing", () => {
  it("parseStrictUtcTimestamp accepts valid UTC ISO and rejects rollover or offsets", () => {
    expect(parseStrictUtcTimestamp("2026-08-10T01:02:03.456Z")?.toISOString()).toBe("2026-08-10T01:02:03.456Z");
    expect(parseStrictUtcTimestamp("2026-08-10T01:02:03Z")?.toISOString()).toBe("2026-08-10T01:02:03.000Z");
    expect(parseStrictUtcTimestamp("2026-02-31T00:00:00Z")).toBeNull();
    expect(parseStrictUtcTimestamp("2026-08-10T01:02:03+08:00")).toBeNull();
    expect(parseStrictUtcTimestamp("2026-08-10T01:02:03")).toBeNull();
  });

  it("parseExplicitOffsetTimestamp converts offsets and blocks naive/rollover/out-of-range offsets", () => {
    expect(parseExplicitOffsetTimestamp("2026-08-10T09:00:00+08:00")?.toISOString()).toBe("2026-08-10T01:00:00.000Z");
    expect(parseExplicitOffsetTimestamp("2026-08-10T09:00:00+05:30")?.toISOString()).toBe("2026-08-10T03:30:00.000Z");
    expect(parseExplicitOffsetTimestamp("2026-08-10T09:00:00z")?.toISOString()).toBe("2026-08-10T09:00:00.000Z");
    expect(parseExplicitOffsetTimestamp("2026-08-10T09:00:00")).toBeNull();
    expect(parseExplicitOffsetTimestamp("2026-02-30T00:00:00Z")).toBeNull();
    expect(parseExplicitOffsetTimestamp("2026-08-10T09:00:00+15:00")).toBeNull();
    expect(normalizeToUtcIso("2026-08-10T09:00:00+08:00")).toBe("2026-08-10T01:00:00.000Z");
    expect(normalizeToUtcIso("2026-08-10 09:00:00")).toBeNull();
  });
});

describe("wallClockToUtc / utcToWallClock / helpers", () => {
  it("handles explicit-offset strings (with or without seconds), rejects naive rollover, and guards extreme dates", () => {
    expect(wallClockToUtc("2026-06-10T08:00:00Z", "Asia/Shanghai").toISOString()).toBe("2026-06-10T08:00:00.000Z");
    expect(wallClockToUtc("2026-06-10T08:00Z", "Asia/Shanghai").toISOString()).toBe("2026-06-10T08:00:00.000Z");
    expect(wallClockToUtc("2026-06-10T08:00+08:00", "America/New_York").toISOString()).toBe("2026-06-10T00:00:00.000Z");
    expect(wallClockToUtc("2026-06-10T08:00:00+08:00", "America/New_York").toISOString()).toBe("2026-06-10T00:00:00.000Z");
    expect(Number.isNaN(wallClockToUtc("2026-02-31T00:00", "UTC").getTime())).toBe(true);
    expect(Number.isNaN(wallClockToUtc("99999-01-01T00:00", "UTC").getTime())).toBe(true);
    expect(utcToWallClock(new Date("2026-06-10T00:00:00.500Z"), "Asia/Calcutta")).toBe("2026-06-10T05:30");
  });

  it("formats offset labels, cookie headers, and timezone lists", () => {
    const winter = new Date("2026-01-15T12:00:00Z");
    const summer = new Date("2026-07-15T12:00:00Z");
    expect(formatUtcOffsetLabel("UTC", winter)).toBe("UTC");
    expect(formatUtcOffsetLabel("Asia/Shanghai", winter)).toBe("UTC+08:00");
    expect(formatUtcOffsetLabel("Asia/Kolkata", winter)).toBe("UTC+05:30");
    expect(formatUtcOffsetLabel("America/New_York", winter)).toBe("UTC-05:00");
    expect(formatUtcOffsetLabel("America/New_York", summer)).toBe("UTC-04:00");

    const cookies = buildTimezoneCookieHeader("Asia/Calcutta", "manual");
    expect(cookies[0]).toContain("tokenizer_tz=Asia%2FKolkata");
    expect(cookies[1]).toContain("tokenizer_tz_mode=manual");

    const list = getTimezoneList(["Asia/Calcutta"]);
    expect(list).toContain("UTC");
    expect(list).toContain("Asia/Kolkata");
    expect(list).not.toContain("Asia/Calcutta");
  });
});
