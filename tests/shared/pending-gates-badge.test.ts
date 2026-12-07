import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  cleanup: undefined as undefined | (() => void),
  trackDeps: false,
  prevDeps: undefined as unknown[] | undefined,
  pathname: "/",
  pendingState: null as number | null,
  setPending: vi.fn((value: number | null) => {
    mocks.pendingState = value;
  }),
  windowListeners: new Map<string, Set<(event: Event) => void>>(),
  docListeners: new Map<string, Set<() => void>>(),
  fetch: vi.fn()
}));

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState: (initial: number | null) => {
      if (mocks.pendingState === null && initial !== null) mocks.pendingState = initial;
      return [mocks.pendingState, mocks.setPending] as const;
    },
    useEffect: (effect: () => void | (() => void), deps?: unknown[]) => {
      if (
        mocks.trackDeps &&
        deps &&
        mocks.prevDeps &&
        deps.length === mocks.prevDeps.length &&
        deps.every((d, i) => Object.is(d, mocks.prevDeps![i]))
      ) {
        return;
      }
      mocks.prevDeps = deps;
      mocks.cleanup?.();
      const cleanup = effect();
      mocks.cleanup = typeof cleanup === "function" ? cleanup : undefined;
    }
  };
});
vi.mock("next/navigation", () => ({ usePathname: () => mocks.pathname }));
vi.mock("next/link", () => ({ default: "a" }));

import {
  nextPendingGatesDelayMs,
  PENDING_GATES_MAX_BACKOFF_MS,
  PENDING_GATES_POLL_MS,
  PENDING_GATES_SYNC_EVENT,
  PendingGatesBadge,
  PendingGatesSync,
  shouldRenderPendingBadge
} from "../../app/_components/pending-gates-badge";

async function flushMicrotasks() {
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
}

describe("pending gates badge", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.cleanup = undefined;
    mocks.trackDeps = false;
    mocks.prevDeps = undefined;
    mocks.pathname = "/";
    mocks.pendingState = null;
    mocks.windowListeners.clear();
    mocks.docListeners.clear();
    vi.stubGlobal("fetch", mocks.fetch);
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        addEventListener: vi.fn((type: string, listener: (e: Event) => void) => {
          const set = mocks.windowListeners.get(type) ?? new Set();
          set.add(listener);
          mocks.windowListeners.set(type, set);
        }),
        removeEventListener: vi.fn((type: string, listener: (e: Event) => void) => {
          mocks.windowListeners.get(type)?.delete(listener);
        }),
        dispatchEvent: vi.fn((event: Event) => {
          for (const listener of mocks.windowListeners.get(event.type) ?? []) listener(event);
          return true;
        })
      }
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        visibilityState: "visible",
        addEventListener: vi.fn((type: string, listener: () => void) => {
          const set = mocks.docListeners.get(type) ?? new Set();
          set.add(listener);
          mocks.docListeners.set(type, set);
        }),
        removeEventListener: vi.fn((type: string, listener: () => void) => {
          mocks.docListeners.get(type)?.delete(listener);
        })
      }
    });
  });

  afterEach(() => {
    mocks.cleanup?.();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "document");
  });

  it("keeps the poll cadence aligned with the /harness AutoRefresh interval", () => {
    expect(PENDING_GATES_POLL_MS).toBe(30_000);
    expect(PENDING_GATES_MAX_BACKOFF_MS).toBe(120_000);
  });

  it("computes exponential backoff 30s -> 60s -> 120s capped", () => {
    expect(nextPendingGatesDelayMs(0)).toBe(30_000);
    expect(nextPendingGatesDelayMs(1)).toBe(60_000);
    expect(nextPendingGatesDelayMs(2)).toBe(120_000);
    expect(nextPendingGatesDelayMs(5)).toBe(120_000);
  });

  it("renders only for a positive count; zero and load-failure stay silent", () => {
    expect(shouldRenderPendingBadge(3)).toBe(true);
    expect(shouldRenderPendingBadge(0)).toBe(false);
    expect(shouldRenderPendingBadge(null)).toBe(false);
  });

  it("skips polling on /harness and receives authoritative count via PendingGatesSync", () => {
    mocks.pathname = "/harness";
    PendingGatesBadge();

    expect(mocks.fetch).not.toHaveBeenCalled();

    // Dispatch sync event directly (PendingGatesSync's effect dispatches the same event).
    window.dispatchEvent(new CustomEvent(PENDING_GATES_SYNC_EVENT, { detail: { count: 4 } }));
    expect(mocks.setPending).toHaveBeenCalledWith(4);

    // Triggering PendingGatesSync clears/runs its own effect dispatching the sync event.
    const syncSpy = vi.fn();
    window.addEventListener(PENDING_GATES_SYNC_EVENT, syncSpy);
    PendingGatesSync({ count: 2 });
    expect(syncSpy).toHaveBeenCalledOnce();
    expect((syncSpy.mock.calls[0][0] as CustomEvent<{ count: number }>).detail).toEqual({ count: 2 });
  });

  it("backs off 30s -> 60s -> 120s on failures and resets to 30s after recovery", async () => {
    mocks.fetch.mockResolvedValue({ ok: false, status: 503 });
    PendingGatesBadge();
    await flushMicrotasks();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);

    // 1st failure -> 60_000ms backoff
    vi.advanceTimersByTime(59_999);
    await flushMicrotasks();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await flushMicrotasks();
    expect(mocks.fetch).toHaveBeenCalledTimes(2);

    // 2nd failure -> 120_000ms backoff, and recover on next call
    mocks.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ pending: 2 }) });
    vi.advanceTimersByTime(119_999);
    await flushMicrotasks();
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    await flushMicrotasks();
    expect(mocks.fetch).toHaveBeenCalledTimes(3);
    expect(mocks.setPending).toHaveBeenLastCalledWith(2);

    // After success, reset back to 30_000ms cadence
    vi.advanceTimersByTime(30_000);
    await flushMicrotasks();
    expect(mocks.fetch).toHaveBeenCalledTimes(4);
  });

  it("aborts in-flight fetch when tab becomes hidden", () => {
    let capturedSignal: AbortSignal | undefined;
    mocks.fetch.mockImplementation((_url: string, init?: { signal?: AbortSignal }) => {
      capturedSignal = init?.signal;
      return new Promise(() => {});
    });

    PendingGatesBadge();
    expect(capturedSignal?.aborted).toBe(false);

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    for (const listener of mocks.docListeners.get("visibilitychange") ?? []) listener();
    expect(capturedSignal?.aborted).toBe(true);
  });

  it("does not re-fetch pending-count across non-harness menu navigations", async () => {
    mocks.trackDeps = true;
    mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({ pending: 1 }) });

    mocks.pathname = "/";
    PendingGatesBadge();
    await flushMicrotasks();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);

    // Navigating across /, /events, /devices keeps [isHarnessPage=false] stable -> 0 extra fetches
    mocks.pathname = "/events";
    PendingGatesBadge();
    await flushMicrotasks();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);

    mocks.pathname = "/devices";
    PendingGatesBadge();
    await flushMicrotasks();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);

    // Entering /harness flips isHarnessPage -> true and stops polling
    mocks.pathname = "/harness";
    PendingGatesBadge();
    await flushMicrotasks();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });
});
