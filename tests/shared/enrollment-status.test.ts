import { describe, expect, it } from "vitest";
import {
  enrollmentPollDelayMs,
  formatEnrollmentSuccessHeading,
  isEnrollmentClaimed,
  resolveClaimedEnrollment
} from "@/shared/enrollment-status";

describe("enrollment claim status", () => {
  it("does not claim this flow when an unrelated new device exists", () => {
    const thisEnrollment = {
      usedAt: null,
      usedById: null,
      deviceName: null,
      expiresAt: "2026-08-10T18:00:00.000Z"
    };

    expect(isEnrollmentClaimed(thisEnrollment)).toBe(false);
    expect(resolveClaimedEnrollment(thisEnrollment)).toBeNull();
  });

  it("claims only when this enrollment has a non-empty usedById", () => {
    expect(isEnrollmentClaimed({ usedById: "device-1" })).toBe(true);
    expect(isEnrollmentClaimed({ usedById: "" })).toBe(false);
    expect(isEnrollmentClaimed({ usedById: null })).toBe(false);
  });

  it("resolves claimed enrollment regardless of deviceName and never falls back to usedById", () => {
    expect(resolveClaimedEnrollment({ usedById: null, deviceName: "Named but unclaimed" })).toBeNull();
    expect(resolveClaimedEnrollment({ usedById: "", deviceName: "Empty usedById" })).toBeNull();

    const named = resolveClaimedEnrollment({ usedById: "device-1", deviceName: "  MacBook Pro  " });
    expect(named).toEqual({ deviceId: "device-1", name: "MacBook Pro" });
    expect(formatEnrollmentSuccessHeading(named?.name)).toBe("已连接:MacBook Pro");

    for (const missingName of [null, "", "   "] as const) {
      const claimed = resolveClaimedEnrollment({ usedById: "device-raw-id-99", deviceName: missingName });
      expect(claimed).toEqual({ deviceId: "device-raw-id-99", name: null });
      const heading = formatEnrollmentSuccessHeading(claimed?.name);
      expect(heading).toBe("新设备已连接");
      expect(heading).not.toContain("device-raw-id-99");
    }
  });
});

describe("enrollment polling backoff", () => {
  it("backs off exponentially and caps the delay", () => {
    expect([0, 1, 2, 3, 4, 5].map(enrollmentPollDelayMs)).toEqual([1000, 2000, 4000, 8000, 10000, 10000]);
    expect(enrollmentPollDelayMs(-1)).toBe(1000);
  });
});
