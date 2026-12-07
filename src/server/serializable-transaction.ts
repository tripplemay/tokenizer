import { Prisma } from "@prisma/client";

const SERIALIZATION_FAILURE_CODE = "P2034";
export const MAX_SERIALIZABLE_ATTEMPTS = 6;
export const SERIALIZABLE_BASE_DELAY_MS = 20;
export const SERIALIZABLE_MAX_DELAY_MS = 320;

export const SERIALIZABLE_TX_OPTIONS = {
  isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
  maxWait: 5_000,
  timeout: 15_000
} as const;

export type RetrySerializableOptions = {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
};

export function isSerializationFailure(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === SERIALIZATION_FAILURE_CODE
  );
}

export function serializationConflictResponse(retryAfterSeconds = 1): Response {
  return Response.json(
    { error: "concurrent state update; please retry", code: "serialization_conflict" },
    { status: 503, headers: { "Retry-After": String(retryAfterSeconds) } }
  );
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Retries PostgreSQL serialization conflicts (P2034) with full-jitter
 * exponential backoff so multi-request contention spreads out instead of
 * lock-stepping into exhaustion. All other failures propagate immediately.
 */
export async function retrySerializableTransaction<T>(
  operation: () => Promise<T>,
  options: RetrySerializableOptions = {}
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? MAX_SERIALIZABLE_ATTEMPTS;
  const baseDelayMs = options.baseDelayMs ?? SERIALIZABLE_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? SERIALIZABLE_MAX_DELAY_MS;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!isSerializationFailure(error) || attempt === maxAttempts) throw error;
      const cap = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const delayMs = Math.max(1, Math.floor(random() * cap));
      await sleep(delayMs);
    }
  }

  throw new Error("unreachable");
}
