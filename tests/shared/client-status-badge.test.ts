import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RECOMPUTE_INTERVAL_MS, subscribeSharedStatusClock } from "../../app/_components/client-status-badge";

describe("shared client status badge clock (F-08)", () => {
  const docListeners = new Map<string, Set<() => void>>();

  beforeEach(() => {
    vi.useFakeTimers();
    docListeners.clear();
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        visibilityState: "visible",
        addEventListener: vi.fn((type: string, listener: () => void) => {
          const set = docListeners.get(type) ?? new Set();
          set.add(listener);
          docListeners.set(type, set);
        }),
        removeEventListener: vi.fn((type: string, listener: () => void) => {
          docListeners.get(type)?.delete(listener);
        })
      }
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    Reflect.deleteProperty(globalThis, "document");
  });

  it("shares a single timer across N subscribers and cleans up on final unsubscribe", () => {
    const a = vi.fn();
    const b = vi.fn();
    const c = vi.fn();

    const unsubA = subscribeSharedStatusClock(a);
    const unsubB = subscribeSharedStatusClock(b);
    const unsubC = subscribeSharedStatusClock(c);

    // Only one interval and one visibilitychange listener should exist regardless of badge count.
    expect(vi.getTimerCount()).toBe(1);
    expect(docListeners.get("visibilitychange")?.size).toBe(1);

    vi.advanceTimersByTime(RECOMPUTE_INTERVAL_MS);
    expect(a).toHaveBeenCalledOnce();
    expect(b).toHaveBeenCalledOnce();
    expect(c).toHaveBeenCalledOnce();

    // Pause while hidden, catch up when visible again.
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    for (const listener of docListeners.get("visibilitychange") ?? []) listener();
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(RECOMPUTE_INTERVAL_MS * 2);
    expect(a).toHaveBeenCalledOnce();

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    for (const listener of docListeners.get("visibilitychange") ?? []) listener();
    expect(a).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);

    unsubA();
    unsubB();
    expect(vi.getTimerCount()).toBe(1);

    unsubC();
    expect(vi.getTimerCount()).toBe(0);
    expect(docListeners.get("visibilitychange")?.size).toBe(0);
  });
});
