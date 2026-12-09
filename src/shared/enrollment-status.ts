export type EnrollmentStatus = {
  usedAt: string | null;
  usedById: string | null;
  deviceName: string | null;
  expiresAt: string;
};

export type ClaimedEnrollmentDevice = {
  deviceId: string;
  name: string | null;
};

export function isEnrollmentClaimed(status: Pick<EnrollmentStatus, "usedById">): boolean {
  return typeof status.usedById === "string" && status.usedById.length > 0;
}

/**
 * Resolve a claimed enrollment device without gating success on `deviceName`.
 * Blank or missing display names normalize to `null` instead of falling back
 * to `usedById` (preventing B2 raw-ID display regression).
 */
export function resolveClaimedEnrollment(
  status: Pick<EnrollmentStatus, "usedById" | "deviceName">
): ClaimedEnrollmentDevice | null {
  if (!isEnrollmentClaimed(status)) return null;
  const trimmed = typeof status.deviceName === "string" ? status.deviceName.trim() : "";
  return {
    deviceId: status.usedById!,
    name: trimmed.length > 0 ? trimmed : null
  };
}

export type EnrollmentHeadingLabels = {
  connectedPrefix?: string;
  newDeviceConnected?: string;
};

/** Format the enrollment success heading without falling back to `usedById`. */
export function formatEnrollmentSuccessHeading(
  deviceName: string | null | undefined,
  labels?: EnrollmentHeadingLabels
): string {
  const trimmed = typeof deviceName === "string" ? deviceName.trim() : "";
  const prefix = labels?.connectedPrefix ?? "已连接:";
  const fallback = labels?.newDeviceConnected ?? "新设备已连接";
  return trimmed.length > 0 ? `${prefix}${trimmed}` : fallback;
}

const INITIAL_POLL_DELAY_MS = 1_000;
const MAX_POLL_DELAY_MS = 10_000;

export function enrollmentPollDelayMs(attempt: number): number {
  return Math.min(MAX_POLL_DELAY_MS, INITIAL_POLL_DELAY_MS * 2 ** Math.max(0, attempt));
}
