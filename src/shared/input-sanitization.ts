import type { DeviceInput, UsageEventInput, UsageSource } from "./usage";

// These are display/transport bounds, not database limits. The hot paths
// clean values to these bounds so one malformed event cannot pin an agent's
// queue forever.
export const MAX_DEVICE_NAME_LENGTH = 200;
export const MAX_SOURCE_LENGTH = 100;
export const MAX_HOSTNAME_LENGTH = 255;
export const MAX_PLATFORM_LENGTH = 100;

const NUL = String.fromCharCode(0);
const CONTROL_CHARACTERS_RE = /[\u0000-\u001F\u007F-\u009F]/g;

export function stripNullBytesFromString(value: string): string {
  return value.indexOf(NUL) === -1 ? value : value.split(NUL).join("");
}

export function stripNullBytesDeep(value: unknown): unknown {
  if (typeof value === "string") return stripNullBytesFromString(value);
  if (Array.isArray(value)) return value.map(stripNullBytesDeep);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[stripNullBytesFromString(k)] = stripNullBytesDeep(v);
    }
    return out;
  }
  return value;
}

export function sanitizeOptionalIngestString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return stripNullBytesFromString(value);
}

export function stripControlCharacters(value: string): string {
  return value.replace(CONTROL_CHARACTERS_RE, "");
}

export function sanitizeBoundedString(value: string, maxLength: number): string {
  return stripControlCharacters(value).slice(0, maxLength);
}

export function isValidDeviceName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_DEVICE_NAME_LENGTH &&
    stripControlCharacters(value) === value
  );
}

export function sanitizeDeviceForIngest(device: DeviceInput): DeviceInput {
  const id = typeof device.id === "string" ? stripNullBytesFromString(device.id) : "";
  const name = typeof device.name === "string" ? sanitizeBoundedString(device.name, MAX_DEVICE_NAME_LENGTH) : "";
  const hostname = typeof device.hostname === "string" ? sanitizeBoundedString(device.hostname, MAX_HOSTNAME_LENGTH) : null;
  const platform = typeof device.platform === "string" ? sanitizeBoundedString(device.platform, MAX_PLATFORM_LENGTH) : null;
  const metadata = device.metadata === undefined ? undefined : stripNullBytesDeep(device.metadata);
  return { ...device, id, name: name || id, hostname, platform, metadata };
}

export function sanitizeUsageEventForIngest(event: UsageEventInput): UsageEventInput {
  const source = typeof event.source === "string" ? sanitizeBoundedString(event.source, MAX_SOURCE_LENGTH) : "";
  const sourceEventId = typeof event.sourceEventId === "string" ? stripNullBytesFromString(event.sourceEventId) : "";
  return {
    ...event,
    source: source as UsageSource,
    sourceEventId,
    projectName: sanitizeOptionalIngestString(event.projectName),
    sessionId: sanitizeOptionalIngestString(event.sessionId),
    workspacePath: sanitizeOptionalIngestString(event.workspacePath),
    localWorkspacePath: sanitizeOptionalIngestString(event.localWorkspacePath),
    repoKey: sanitizeOptionalIngestString(event.repoKey),
    gitRemote: sanitizeOptionalIngestString(event.gitRemote),
    gitBranch: sanitizeOptionalIngestString(event.gitBranch),
    gitCommit: sanitizeOptionalIngestString(event.gitCommit),
    model: sanitizeOptionalIngestString(event.model),
    serviceTier: sanitizeOptionalIngestString(event.serviceTier),
    fallbackFromModel: sanitizeOptionalIngestString(event.fallbackFromModel),
    fallbackToModel: sanitizeOptionalIngestString(event.fallbackToModel),
    rawJson: event.rawJson === undefined ? undefined : stripNullBytesDeep(event.rawJson)
  };
}
