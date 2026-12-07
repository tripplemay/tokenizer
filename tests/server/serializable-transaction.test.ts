import { describe, expect, it, vi } from "vitest";
import {
  MAX_SERIALIZABLE_ATTEMPTS,
  SERIALIZABLE_TX_OPTIONS,
  isSerializationFailure,
  retrySerializableTransaction,
  serializationConflictResponse
} from "@/server/serializable-transaction";

function p2034Error() {
  return Object.assign(new Error("Transaction failed due to a write conflict or a deadlock."), { code: "P2034" });
}

describe("retrySerializableTransaction (B-22)", () => {
  it("retries P2034 up to MAX_SERIALIZABLE_ATTEMPTS=6 with exponential full-jitter backoff", async () => {
    const delays: number[] = [];
    const sleep = vi.fn(async (ms: number) => {
      delays.push(ms);
    });
    const op = vi
      .fn()
      .mockRejectedValueOnce(p2034Error())
      .mockRejectedValueOnce(p2034Error())
      .mockRejectedValueOnce(p2034Error())
      .mockRejectedValueOnce(p2034Error())
      .mockRejectedValueOnce(p2034Error())
      .mockResolvedValueOnce("ok");

    const result = await retrySerializableTransaction(op, {
      sleep,
      random: () => 0.5
    });

    expect(MAX_SERIALIZABLE_ATTEMPTS).toBe(6);
    expect(result).toBe("ok");
    expect(op).toHaveBeenCalledTimes(6);
    expect(delays).toEqual([10, 20, 40, 80, 160]);
  });

  it("rethrows P2034 after exhausting all 6 attempts", async () => {
    const sleep = vi.fn(async () => {});
    const op = vi.fn().mockRejectedValue(p2034Error());

    await expect(retrySerializableTransaction(op, { sleep, random: () => 0.5 })).rejects.toThrow(/write conflict/);
    expect(op).toHaveBeenCalledTimes(6);
    expect(sleep).toHaveBeenCalledTimes(5);
  });

  it("propagates non-P2034 failures immediately without sleeping or retrying", async () => {
    const sleep = vi.fn(async () => {});
    const op = vi.fn().mockRejectedValueOnce(Object.assign(new Error("unique violation"), { code: "P2002" }));

    await expect(retrySerializableTransaction(op, { sleep })).rejects.toThrow("unique violation");
    expect(op).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("exports bounded Serializable tx options and 503 Retry-After conflict response", async () => {
    expect(SERIALIZABLE_TX_OPTIONS).toMatchObject({
      isolationLevel: "Serializable",
      maxWait: 5_000,
      timeout: 15_000
    });
    expect(isSerializationFailure(p2034Error())).toBe(true);
    expect(isSerializationFailure(new Error("boom"))).toBe(false);

    const response = serializationConflictResponse();
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("1");
    expect(await response.json()).toEqual({
      error: "concurrent state update; please retry",
      code: "serialization_conflict"
    });
  });
});
