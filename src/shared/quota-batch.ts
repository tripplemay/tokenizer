export const MAX_QUOTA_BATCH_SNAPSHOTS = 100;
export const MAX_QUOTA_PROVIDER_LENGTH = 64;
export const MAX_QUOTA_ACCOUNT_KEY_LENGTH = 128;
export const MAX_QUOTA_WINDOW_KEY_LENGTH = 128;
export const MAX_QUOTA_UNIT_LENGTH = 32;
export const MAX_QUOTA_DEVICE_ID_LENGTH = 128;
export const MAX_QUOTA_RAW_JSON_BYTES = 16_384;

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;

export type ValidatedQuotaSnapshot = {
  provider: string;
  accountKey: string;
  windowKey: string;
  utilization?: number;
  usedRaw?: number;
  limitRaw?: number;
  unit?: string;
  resetsAt?: Date;
  rawJson?: unknown;
};

export type ParsedQuotaSnapshotBatch = {
  error?: string;
  deviceId?: string;
  snapshots: ValidatedQuotaSnapshot[];
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateRequiredString(
  value: unknown,
  field: string,
  maxLength: number
): { value?: string; error?: string } {
  if (typeof value !== "string") {
    return { error: `${field} must be a non-empty string` };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return { error: `${field} must be a non-empty string` };
  }
  if (trimmed.length > maxLength) {
    return { error: `${field} exceeds max length of ${maxLength}` };
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return { error: `${field} contains invalid control characters` };
  }
  return { value: trimmed };
}

function validateOptionalRawInt(
  value: unknown,
  field: string
): { value?: number; error?: string } {
  if (value === undefined || value === null) return {};
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return { error: `${field} must be a non-negative finite number` };
  }
  const rounded = Math.round(value);
  if (!Number.isSafeInteger(rounded)) {
    return { error: `${field} must be a safe integer` };
  }
  return { value: rounded };
}

export function parseQuotaSnapshotBatchBody(raw: unknown): ParsedQuotaSnapshotBatch {
  if (!isPlainObject(raw)) {
    return { error: "invalid JSON body", snapshots: [] };
  }

  let deviceId: string | undefined;
  if (raw.device !== undefined) {
    if (!isPlainObject(raw.device)) {
      return { error: "device must be an object", snapshots: [] };
    }
    const parsedId = validateRequiredString(raw.device.id, "device.id", MAX_QUOTA_DEVICE_ID_LENGTH);
    if (parsedId.error) return { error: parsedId.error, snapshots: [] };
    deviceId = parsedId.value;
  }

  if (!Array.isArray(raw.snapshots)) {
    return { error: "snapshots required", snapshots: [] };
  }
  if (raw.snapshots.length > MAX_QUOTA_BATCH_SNAPSHOTS) {
    return {
      error: `snapshots exceeds max batch size of ${MAX_QUOTA_BATCH_SNAPSHOTS}`,
      snapshots: [],
    };
  }

  const snapshots: ValidatedQuotaSnapshot[] = [];
  for (let i = 0; i < raw.snapshots.length; i += 1) {
    const entry = raw.snapshots[i];
    if (!isPlainObject(entry)) {
      return { error: `snapshots[${i}] must be an object`, snapshots: [] };
    }

    const provider = validateRequiredString(entry.provider, `snapshots[${i}].provider`, MAX_QUOTA_PROVIDER_LENGTH);
    if (provider.error || !provider.value) {
      return { error: provider.error ?? `snapshots[${i}].provider invalid`, snapshots: [] };
    }
    const accountKey = validateRequiredString(
      entry.accountKey,
      `snapshots[${i}].accountKey`,
      MAX_QUOTA_ACCOUNT_KEY_LENGTH
    );
    if (accountKey.error || !accountKey.value) {
      return { error: accountKey.error ?? `snapshots[${i}].accountKey invalid`, snapshots: [] };
    }
    const windowKey = validateRequiredString(
      entry.windowKey,
      `snapshots[${i}].windowKey`,
      MAX_QUOTA_WINDOW_KEY_LENGTH
    );
    if (windowKey.error || !windowKey.value) {
      return { error: windowKey.error ?? `snapshots[${i}].windowKey invalid`, snapshots: [] };
    }

    let utilization: number | undefined;
    if (entry.utilization !== undefined && entry.utilization !== null) {
      if (
        typeof entry.utilization !== "number" ||
        !Number.isFinite(entry.utilization) ||
        entry.utilization < 0 ||
        entry.utilization > 1
      ) {
        return {
          error: `snapshots[${i}].utilization must be a finite number between 0 and 1`,
          snapshots: [],
        };
      }
      utilization = entry.utilization;
    }

    const usedRaw = validateOptionalRawInt(entry.usedRaw, `snapshots[${i}].usedRaw`);
    if (usedRaw.error) return { error: usedRaw.error, snapshots: [] };
    const limitRaw = validateOptionalRawInt(entry.limitRaw, `snapshots[${i}].limitRaw`);
    if (limitRaw.error) return { error: limitRaw.error, snapshots: [] };

    let unit: string | undefined;
    if (entry.unit !== undefined && entry.unit !== null) {
      if (typeof entry.unit !== "string") {
        return { error: `snapshots[${i}].unit must be a string`, snapshots: [] };
      }
      const trimmedUnit = entry.unit.trim();
      if (trimmedUnit.length > MAX_QUOTA_UNIT_LENGTH) {
        return {
          error: `snapshots[${i}].unit exceeds max length of ${MAX_QUOTA_UNIT_LENGTH}`,
          snapshots: [],
        };
      }
      if (CONTROL_CHAR_RE.test(trimmedUnit)) {
        return { error: `snapshots[${i}].unit contains invalid control characters`, snapshots: [] };
      }
      if (trimmedUnit.length > 0) unit = trimmedUnit;
    }

    let resetsAt: Date | undefined;
    if (entry.resetsAt !== undefined && entry.resetsAt !== null) {
      if (typeof entry.resetsAt !== "string" || !entry.resetsAt.trim()) {
        return { error: `snapshots[${i}].resetsAt must be a valid date string`, snapshots: [] };
      }
      const trimmedResets = entry.resetsAt.trim();
      const parsedMs = Date.parse(trimmedResets);
      const date = new Date(parsedMs);
      if (!Number.isFinite(parsedMs) || !Number.isFinite(date.getTime())) {
        return { error: `snapshots[${i}].resetsAt must be a valid date string`, snapshots: [] };
      }
      resetsAt = date;
    }

    if (entry.rawJson !== undefined) {
      let serialized: string | undefined;
      try {
        serialized = JSON.stringify(entry.rawJson);
      } catch {
        return { error: `snapshots[${i}].rawJson must be JSON-serializable`, snapshots: [] };
      }
      if (typeof serialized !== "string") {
        return { error: `snapshots[${i}].rawJson must be JSON-serializable`, snapshots: [] };
      }
      if (Buffer.byteLength(serialized, "utf8") > MAX_QUOTA_RAW_JSON_BYTES) {
        return {
          error: `snapshots[${i}].rawJson exceeds max size of ${MAX_QUOTA_RAW_JSON_BYTES} bytes`,
          snapshots: [],
        };
      }
    }

    snapshots.push({
      provider: provider.value,
      accountKey: accountKey.value,
      windowKey: windowKey.value,
      ...(utilization !== undefined ? { utilization } : {}),
      ...(usedRaw.value !== undefined ? { usedRaw: usedRaw.value } : {}),
      ...(limitRaw.value !== undefined ? { limitRaw: limitRaw.value } : {}),
      ...(unit !== undefined ? { unit } : {}),
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      ...(entry.rawJson !== undefined ? { rawJson: entry.rawJson } : {}),
    });
  }

  return {
    ...(deviceId !== undefined ? { deviceId } : {}),
    snapshots,
  };
}
