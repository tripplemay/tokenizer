import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  cleanup: undefined as undefined | (() => void),
  listeners: new Map<string, Set<(event?: unknown) => void>>(),
  windowListeners: new Map<string, Set<(event?: unknown) => void>>(),
  pending: false,
  ref: { current: undefined as unknown },
  refresh: vi.fn(),
  startTransition: vi.fn((callback: () => void) => callback()),
  fetch: vi.fn()
}));

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useEffect: (effect: () => void | (() => void)) => {
      mocks.cleanup?.();
      const cleanup = effect();
      mocks.cleanup = typeof cleanup === "function" ? cleanup : undefined;
    },
    useRef: <T,>(initialValue: T) => {
      if (mocks.ref.current === undefined) {
        mocks.ref.current = initialValue;
      }
      return mocks.ref as { current: T };
    },
    useTransition: () => [mocks.pending, mocks.startTransition] as const
  };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));

import { AutoRefresh } from "../../app/_components/auto-refresh";

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

describe("AutoRefresh", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.cleanup = undefined;
    mocks.listeners.clear();
    mocks.windowListeners.clear();
    mocks.pending = false;
    mocks.ref.current = undefined;
    vi.stubGlobal("fetch", mocks.fetch);
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        visibilityState: "visible",
        addEventListener: vi.fn((type: string, listener: (event?: unknown) => void) => {
          const listeners = mocks.listeners.get(type) ?? new Set();
          listeners.add(listener);
          mocks.listeners.set(type, listeners);
        }),
        removeEventListener: vi.fn((type: string, listener: (event?: unknown) => void) => {
          mocks.listeners.get(type)?.delete(listener);
        })
      }
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        addEventListener: vi.fn((type: string, listener: (event?: unknown) => void) => {
          const listeners = mocks.windowListeners.get(type) ?? new Set();
          listeners.add(listener);
          mocks.windowListeners.set(type, listeners);
        }),
        removeEventListener: vi.fn((type: string, listener: (event?: unknown) => void) => {
          mocks.windowListeners.get(type)?.delete(listener);
        })
      }
    });
  });

  afterEach(() => {
    mocks.cleanup?.();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(globalThis, "document");
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "navigator");
  });

  it("does not enqueue another refresh while the previous transition is pending", () => {
    AutoRefresh({ intervalMs: 1_000 });
    vi.advanceTimersByTime(1_000);
    expect(mocks.refresh).toHaveBeenCalledOnce();

    mocks.pending = true;
    AutoRefresh({ intervalMs: 1_000 });
    vi.advanceTimersByTime(5_000);
    expect(mocks.refresh).toHaveBeenCalledOnce();

    mocks.pending = false;
    AutoRefresh({ intervalMs: 1_000 });
    vi.advanceTimersByTime(999);
    expect(mocks.refresh).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });

  it("pauses while hidden and refreshes immediately when visible again", () => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    AutoRefresh({ intervalMs: 1_000 });

    vi.advanceTimersByTime(5_000);
    expect(mocks.refresh).not.toHaveBeenCalled();

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    for (const listener of mocks.listeners.get("visibilitychange") ?? []) listener();
    expect(mocks.refresh).toHaveBeenCalledOnce();
  });

  it("enforces cooldown across rapid tab switches before triggering refresh", () => {
    AutoRefresh({ intervalMs: 1_000 });
    vi.advanceTimersByTime(200);

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    for (const listener of mocks.listeners.get("visibilitychange") ?? []) listener();
    vi.advanceTimersByTime(100);

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    for (const listener of mocks.listeners.get("visibilitychange") ?? []) listener();
    expect(mocks.refresh).not.toHaveBeenCalled();

    vi.advanceTimersByTime(699);
    expect(mocks.refresh).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(mocks.refresh).toHaveBeenCalledOnce();
  });

  it("clears the timer and visibility listener on unmount", () => {
    AutoRefresh({ intervalMs: 1_000 });
    const listener = [...(mocks.listeners.get("visibilitychange") ?? [])][0];
    const pageShowListener = [...(mocks.windowListeners.get("pageshow") ?? [])][0];

    mocks.cleanup?.();
    vi.advanceTimersByTime(5_000);

    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(document.removeEventListener).toHaveBeenCalledWith("visibilitychange", listener);
    expect(mocks.listeners.get("visibilitychange")).toEqual(new Set());
    expect(window.removeEventListener).toHaveBeenCalledWith("pageshow", pageShowListener);
  });

  it("decouples 3s visibility cooldown from 60s interval and checks versionUrl without wasting renders", async () => {
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ version: "boot:1:0:0:0:0" })
    });

    AutoRefresh({
      intervalMs: 60_000,
      versionUrl: "/api/dashboard/version",
      initialVersion: "boot:1:0:0:0:0",
      versionPollMs: 15_000
    });
    await flushMicrotasks();
    // Initial mount check sees same version -> no refresh triggered.
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.refresh).not.toHaveBeenCalled();

    // Hide briefly for 1s (< 3s cooldown), show -> should NOT trigger immediate probe/refresh.
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    for (const listener of mocks.listeners.get("visibilitychange") ?? []) listener();
    vi.advanceTimersByTime(1_000);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    for (const listener of mocks.listeners.get("visibilitychange") ?? []) listener();
    await flushMicrotasks();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.refresh).not.toHaveBeenCalled();

    // Hide for 4s (>= 3s cooldown, still far below 60s), return when server version bumped -> refreshes immediately!
    vi.advanceTimersByTime(4_000);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    for (const listener of mocks.listeners.get("visibilitychange") ?? []) listener();
    vi.advanceTimersByTime(4_000);
    mocks.fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ version: "boot:2:0:0:0:0" })
    });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    for (const listener of mocks.listeners.get("visibilitychange") ?? []) listener();
    await flushMicrotasks();

    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it("refreshes immediately on mount when initialVersion is already stale (e.g. Browser Back)", async () => {
    mocks.fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ version: "boot:9:0:0:0:0" })
    });

    AutoRefresh({
      intervalMs: 60_000,
      versionUrl: "/api/dashboard/version",
      initialVersion: "boot:8:0:0:0:0",
      versionPollMs: 15_000
    });
    await flushMicrotasks();

    expect(mocks.refresh).toHaveBeenCalledOnce();
  });

  it("refreshes on 15s poll only when server version changes and on bfcache pageshow", async () => {
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ version: "boot:1:0:0:0:0" })
    });

    AutoRefresh({
      intervalMs: 60_000,
      versionUrl: "/api/dashboard/version",
      initialVersion: "boot:1:0:0:0:0",
      versionPollMs: 15_000
    });
    await flushMicrotasks();
    expect(mocks.refresh).not.toHaveBeenCalled();

    // 15s later: unchanged version -> no router.refresh()
    vi.advanceTimersByTime(15_000);
    await flushMicrotasks();
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.refresh).not.toHaveBeenCalled();

    // 30s later: version changed -> triggers router.refresh() immediately!
    mocks.fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ version: "boot:2:0:0:0:0" })
    });
    vi.advanceTimersByTime(15_000);
    await flushMicrotasks();
    expect(mocks.refresh).toHaveBeenCalledTimes(1);

    // Simulate bfcache restoration (`pageshow` with persisted: true)
    for (const listener of mocks.windowListeners.get("pageshow") ?? []) {
      listener({ persisted: true });
    }
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });

  it("skips polling/refresh while offline and recovers when online event fires", async () => {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { onLine: false }
    });
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ version: "boot:2:0:0:0:0" })
    });

    AutoRefresh({
      intervalMs: 1_000,
      versionUrl: "/api/dashboard/version",
      initialVersion: "boot:1:0:0:0:0",
      versionPollMs: 500
    });
    await flushMicrotasks();
    vi.advanceTimersByTime(5_000);
    await flushMicrotasks();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.refresh).not.toHaveBeenCalled();

    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { onLine: true }
    });
    for (const listener of mocks.windowListeners.get("online") ?? []) {
      listener();
    }
    await flushMicrotasks();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });
});
