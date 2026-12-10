export const HARNESS_STEERING_KINDS = ["pause", "cancel", "note"] as const;
export type HarnessSteeringKind = (typeof HARNESS_STEERING_KINDS)[number];

export const HARNESS_STEERING_STATUSES = ["pending", "delivered", "revoked", "expired"] as const;
export type HarnessSteeringStatus = (typeof HARNESS_STEERING_STATUSES)[number];

export const HARNESS_STEERING_ACTIVE_STATUSES = ["pending", "delivered"] as const;

export const STEERING_TTL_DEFAULT_MINUTES = 60;
export const STEERING_TTL_MIN_MINUTES = 5;
export const STEERING_TTL_MAX_MINUTES = 1440;
export const STEERING_REASON_MAX_LENGTH = 500;
export const STEERING_NONCE_MIN_LENGTH = 8;

const UTC_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

const PAYLOAD_KEYS = [
  "schema_version",
  "directive_id",
  "project_id",
  "repo_key",
  "kind",
  "target_batch",
  "reason",
  "issuer",
  "issued_at",
  "expires_at",
  "nonce",
] as const;

const ENVELOPE_KEYS = [...PAYLOAD_KEYS, "sig"] as const;

export type HarnessSteeringPayload = {
  schema_version: 1;
  directive_id: string;
  project_id: string;
  repo_key: string;
  kind: HarnessSteeringKind;
  target_batch: string | null;
  reason: string;
  issuer: string;
  issued_at: string;
  expires_at: string;
  nonce: string;
};

export type HarnessSignedSteeringEnvelope = HarnessSteeringPayload & {
  sig: string;
};

export type HarnessSteeringDirectiveSummary = {
  id: string;
  directiveId: string;
  kind: HarnessSteeringKind;
  targetBatch: string | null;
  reason: string;
  status: HarnessSteeringStatus;
  issuedBy: string;
  issuedAt: string;
  expiresAt: string;
  deliveredAt: string | null;
  revokedAt: string | null;
  createdAt: string;
};

export type IssueSteeringInput = {
  projectId: string;
  kind: HarnessSteeringKind;
  reason: string;
  targetBatch: string | null;
  ttlMinutes: number;
};

export type RelaySteeringAckInput = {
  directiveId: string;
  outcome: "delivered" | "rejected";
  error?: string;
};

type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: string; reason: string };

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function hasExactKeys(obj: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(obj);
  if (keys.length !== expected.length) return false;
  return expected.every((key) => Object.prototype.hasOwnProperty.call(obj, key));
}

function nonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function parseUtcDate(value: unknown): Date | null {
  if (typeof value !== "string" || !UTC_TIMESTAMP_PATTERN.test(value)) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function isHarnessSteeringKind(value: unknown): value is HarnessSteeringKind {
  return typeof value === "string" && (HARNESS_STEERING_KINDS as readonly string[]).includes(value);
}

export function isHarnessSteeringStatus(value: unknown): value is HarnessSteeringStatus {
  return typeof value === "string" && (HARNESS_STEERING_STATUSES as readonly string[]).includes(value);
}

export function isSteeringDirectiveActive(
  directive: { status: string; expiresAt: string | Date },
  now: Date = new Date()
): boolean {
  if (directive.status !== "pending" && directive.status !== "delivered") return false;
  const expiresAt =
    directive.expiresAt instanceof Date ? directive.expiresAt : new Date(directive.expiresAt);
  if (Number.isNaN(expiresAt.getTime())) return false;
  return expiresAt.getTime() > now.getTime();
}

export function isValidEd25519Base64Signature(value: unknown): value is string {
  if (typeof value !== "string" || !BASE64_PATTERN.test(value) || value.length % 4 !== 0) {
    return false;
  }
  if (typeof Buffer !== "undefined") {
    return Buffer.from(value, "base64").length === 64;
  }
  const decoded = atob(value);
  return decoded.length === 64;
}

export function validateSignedSteeringPayload(
  input: unknown,
  options?: { now?: string | Date; expectedRepoKey?: string | null }
): ValidationResult<HarnessSteeringPayload> {
  const obj = asRecord(input);
  if (!obj) return { ok: false, code: "invalid_shape", reason: "steering payload must be an object" };
  if (!hasExactKeys(obj, PAYLOAD_KEYS)) {
    return { ok: false, code: "invalid_keys", reason: "steering payload keys do not match whitelist" };
  }
  if (obj.schema_version !== 1 || !Number.isInteger(obj.schema_version)) {
    return { ok: false, code: "invalid_schema_version", reason: "schema_version must be 1" };
  }
  for (const key of ["directive_id", "project_id", "repo_key", "issuer"] as const) {
    if (!nonBlankString(obj[key])) {
      return { ok: false, code: "invalid_field", reason: `${key} must be a non-empty string` };
    }
  }
  if (!isHarnessSteeringKind(obj.kind)) {
    return { ok: false, code: "invalid_kind", reason: "kind must be pause, cancel, or note" };
  }
  if (obj.target_batch !== null && !nonBlankString(obj.target_batch)) {
    return { ok: false, code: "invalid_target_batch", reason: "target_batch must be null or non-empty string" };
  }
  if (!nonBlankString(obj.reason) || obj.reason.length > STEERING_REASON_MAX_LENGTH) {
    return {
      ok: false,
      code: "invalid_reason",
      reason: `reason must be 1..${STEERING_REASON_MAX_LENGTH} characters`,
    };
  }
  if (typeof obj.nonce !== "string" || obj.nonce.length < STEERING_NONCE_MIN_LENGTH) {
    return { ok: false, code: "invalid_nonce", reason: `nonce must be at least ${STEERING_NONCE_MIN_LENGTH} chars` };
  }
  const issuedAt = parseUtcDate(obj.issued_at);
  const expiresAt = parseUtcDate(obj.expires_at);
  if (!issuedAt || !expiresAt) {
    return { ok: false, code: "invalid_timestamp", reason: "issued_at and expires_at must be UTC ISO-8601 strings" };
  }
  if (expiresAt.getTime() <= issuedAt.getTime()) {
    return { ok: false, code: "invalid_expiry", reason: "expires_at must be after issued_at" };
  }
  if (options?.now !== undefined) {
    const nowDate = options.now instanceof Date ? options.now : new Date(options.now);
    if (Number.isNaN(nowDate.getTime()) || expiresAt.getTime() <= nowDate.getTime()) {
      return { ok: false, code: "expired", reason: "steering directive is expired" };
    }
  }
  if (options?.expectedRepoKey && obj.repo_key !== options.expectedRepoKey) {
    return { ok: false, code: "repo_key_mismatch", reason: "repo_key mismatch" };
  }

  return {
    ok: true,
    value: {
      schema_version: 1,
      directive_id: obj.directive_id as string,
      project_id: obj.project_id as string,
      repo_key: obj.repo_key as string,
      kind: obj.kind,
      target_batch: obj.target_batch as string | null,
      reason: obj.reason as string,
      issuer: obj.issuer as string,
      issued_at: obj.issued_at as string,
      expires_at: obj.expires_at as string,
      nonce: obj.nonce,
    },
  };
}

export function validateSignedSteeringEnvelope(
  input: unknown,
  options?: { now?: string | Date; expectedRepoKey?: string | null }
): ValidationResult<HarnessSignedSteeringEnvelope> {
  const obj = asRecord(input);
  if (!obj) return { ok: false, code: "invalid_shape", reason: "steering envelope must be an object" };
  if (!hasExactKeys(obj, ENVELOPE_KEYS)) {
    return { ok: false, code: "invalid_keys", reason: "steering envelope keys do not match whitelist" };
  }
  if (!isValidEd25519Base64Signature(obj.sig)) {
    return { ok: false, code: "invalid_sig", reason: "sig must be a valid 64-byte base64 Ed25519 signature" };
  }
  const { sig, ...rest } = obj;
  const payloadCheck = validateSignedSteeringPayload(rest, options);
  if (!payloadCheck.ok) return payloadCheck;
  return {
    ok: true,
    value: {
      ...payloadCheck.value,
      sig: sig as string,
    },
  };
}

export function parseIssueSteeringBody(input: unknown): ValidationResult<IssueSteeringInput> {
  const obj = asRecord(input);
  if (!obj) return { ok: false, code: "invalid_body", reason: "request body must be a JSON object" };
  if (!nonBlankString(obj.projectId)) {
    return { ok: false, code: "invalid_project_id", reason: "projectId is required" };
  }
  if (!isHarnessSteeringKind(obj.kind)) {
    return { ok: false, code: "invalid_kind", reason: "kind must be pause, cancel, or note" };
  }
  if (!nonBlankString(obj.reason)) {
    return { ok: false, code: "invalid_reason", reason: "reason is required" };
  }
  const reason = obj.reason.trim();
  if (reason.length > STEERING_REASON_MAX_LENGTH) {
    return {
      ok: false,
      code: "invalid_reason",
      reason: `reason must be at most ${STEERING_REASON_MAX_LENGTH} characters`,
    };
  }

  let targetBatch: string | null = null;
  if (obj.targetBatch !== undefined && obj.targetBatch !== null) {
    if (typeof obj.targetBatch !== "string") {
      return { ok: false, code: "invalid_target_batch", reason: "targetBatch must be a string or null" };
    }
    const trimmed = obj.targetBatch.trim();
    if (trimmed.length > 128) {
      return { ok: false, code: "invalid_target_batch", reason: "targetBatch is too long" };
    }
    targetBatch = trimmed.length > 0 ? trimmed : null;
  }

  let ttlMinutes = STEERING_TTL_DEFAULT_MINUTES;
  if (obj.ttlMinutes !== undefined && obj.ttlMinutes !== null) {
    if (typeof obj.ttlMinutes !== "number" || !Number.isInteger(obj.ttlMinutes)) {
      return { ok: false, code: "invalid_ttl", reason: "ttlMinutes must be an integer" };
    }
    if (obj.ttlMinutes < STEERING_TTL_MIN_MINUTES || obj.ttlMinutes > STEERING_TTL_MAX_MINUTES) {
      return {
        ok: false,
        code: "invalid_ttl",
        reason: `ttlMinutes must be between ${STEERING_TTL_MIN_MINUTES} and ${STEERING_TTL_MAX_MINUTES}`,
      };
    }
    ttlMinutes = obj.ttlMinutes;
  }

  return {
    ok: true,
    value: {
      projectId: obj.projectId.trim(),
      kind: obj.kind,
      reason,
      targetBatch,
      ttlMinutes,
    },
  };
}

export function parseRevokeSteeringInput(
  directiveIdParam: string | null,
  body: unknown
): ValidationResult<{ directiveId: string }> {
  if (nonBlankString(directiveIdParam)) {
    return { ok: true, value: { directiveId: directiveIdParam.trim() } };
  }
  const obj = asRecord(body);
  if (obj && nonBlankString(obj.directiveId)) {
    return { ok: true, value: { directiveId: obj.directiveId.trim() } };
  }
  return { ok: false, code: "invalid_directive_id", reason: "directiveId is required" };
}

export function parseRelaySteeringAckBody(input: unknown): ValidationResult<RelaySteeringAckInput> {
  const obj = asRecord(input);
  if (!obj) return { ok: false, code: "invalid_body", reason: "request body must be a JSON object" };
  if (!nonBlankString(obj.directiveId)) {
    return { ok: false, code: "invalid_directive_id", reason: "directiveId is required" };
  }
  if (obj.outcome !== "delivered" && obj.outcome !== "rejected") {
    return { ok: false, code: "invalid_outcome", reason: "outcome must be delivered or rejected" };
  }
  let error: string | undefined;
  if (obj.error !== undefined && obj.error !== null) {
    if (typeof obj.error !== "string") {
      return { ok: false, code: "invalid_error", reason: "error must be a string" };
    }
    error = obj.error.trim().slice(0, 500) || undefined;
  }
  return {
    ok: true,
    value: {
      directiveId: obj.directiveId.trim(),
      outcome: obj.outcome,
      ...(error ? { error } : {}),
    },
  };
}
