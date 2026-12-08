import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatEnrollmentSuccessHeading,
  isEnrollmentClaimed,
  resolveClaimedEnrollment
} from "@/shared/enrollment-status";
import { AGENT_FEATURE_VERSION, MIN_AGENT_FEATURE_VERSION } from "@/shared/agent-feature-version";

const ROOT = process.cwd();

function collectFiles(dir: string, acc: string[] = []): string[] {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      collectFiles(full, acc);
    } else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry)) {
      acc.push(full);
    }
  }
  return acc;
}

afterEach(() => {
  vi.resetModules();
  vi.restoreAllMocks();
});

describe("F001: agent lifecycle SIGTERM hygiene & signal-before-lock ordering", () => {
  it("installs SIGINT/SIGTERM/SIGBREAK/SIGHUP handlers BEFORE acquireAgentLock and cleans up without state clobber on lock error", async () => {
    const order: string[] = [];
    const updateStateMock = vi.fn(() => {
      order.push("updateState");
    });
    const acquireLockMock = vi.fn(() => {
      order.push("acquireAgentLock");
      throw new Error("Tokenizer agent is already running (pid 99999).");
    });

    const onSpy = vi.spyOn(process, "on");
    const offSpy = vi.spyOn(process, "off");

    const signals = ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"] as const;
    const baselineCounts = Object.fromEntries(signals.map((s) => [s, process.listenerCount(s)]));

    vi.resetModules();
    vi.doMock("@/cli/agent-lock", () => ({
      acquireAgentLock: acquireLockMock
    }));
    vi.doMock("@/cli/config", async () => {
      const actual = await vi.importActual<typeof import("@/cli/config")>("@/cli/config");
      return {
        ...actual,
        updateState: updateStateMock
      };
    });

    const { runAgent } = await import("@/cli/agent");

    const originalOn = onSpy.getMockImplementation();
    onSpy.mockImplementation(((event: string, listener: (...args: unknown[]) => void) => {
      if (signals.includes(event as (typeof signals)[number])) {
        order.push(`on:${event}`);
      }
      return originalOn ? originalOn(event, listener) : process;
    }) as typeof process.on);

    await expect(
      runAgent({ heartbeatSeconds: 3600, syncMinutes: 3600, lockPath: "/tmp/unused-eval.lock" })
    ).rejects.toThrow(/already running/i);

    const acquireIdx = order.indexOf("acquireAgentLock");
    expect(acquireIdx).toBeGreaterThanOrEqual(4);
    for (const sig of signals) {
      const idx = order.indexOf(`on:${sig}`);
      expect(idx).toBeGreaterThanOrEqual(0);
      expect(idx).toBeLessThan(acquireIdx);
      expect(process.listenerCount(sig)).toBe(baselineCounts[sig]);
    }
    expect(updateStateMock).not.toHaveBeenCalled();
    expect(offSpy).toHaveBeenCalledTimes(4);
  });

  it("does not overwrite state.json if a termination signal fires before lock acquisition completes", async () => {
    const updateStateMock = vi.fn();
    const lockReleaseMock = vi.fn();
    let capturedSigtermHandler: (() => void) | undefined;

    const realOn = process.on.bind(process);
    vi.spyOn(process, "on").mockImplementation(((event: string, listener: (...args: unknown[]) => void) => {
      if (event === "SIGTERM") capturedSigtermHandler = listener as () => void;
      return realOn(event, listener);
    }) as typeof process.on);

    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

    vi.resetModules();
    vi.doMock("@/cli/agent-lock", () => ({
      acquireAgentLock: vi.fn(() => {
        // Simulate SIGTERM arriving right before acquireAgentLock returns
        capturedSigtermHandler?.();
        return { path: "/tmp/eval-race.lock", pid: process.pid, release: lockReleaseMock };
      })
    }));
    vi.doMock("@/cli/config", async () => {
      const actual = await vi.importActual<typeof import("@/cli/config")>("@/cli/config");
      return {
        ...actual,
        updateState: updateStateMock
      };
    });

    const { runAgent } = await import("@/cli/agent");
    await runAgent({ heartbeatSeconds: 3600, syncMinutes: 3600, lockPath: "/tmp/eval-race.lock" });

    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(updateStateMock).not.toHaveBeenCalled();
    expect(lockReleaseMock).toHaveBeenCalled();
  });

  it("launches CLI child processes in tests/cli/agent-lifecycle.test.ts via node --import tsx (no tsx CLI wrapper)", () => {
    const testSrc = readFileSync(join(ROOT, "tests/cli/agent-lifecycle.test.ts"), "utf8");
    expect(testSrc).not.toContain("tsx/dist/cli.mjs");
    const importTsxMatches = testSrc.match(/["']--import["']\s*,\s*["']tsx["']/g) ?? [];
    expect(importTsxMatches.length).toBeGreaterThanOrEqual(2);
  });
});

describe("F002: complete removal of dead src/Fonts.tsx component", () => {
  it("deletes src/Fonts.tsx and leaves zero code references across src/, app/, and tests/", () => {
    expect(existsSync(join(ROOT, "src/Fonts.tsx"))).toBe(false);

    const files = [
      ...collectFiles(join(ROOT, "src")),
      ...collectFiles(join(ROOT, "app")),
      ...collectFiles(join(ROOT, "tests"))
    ];

    const selfPath = join(ROOT, "tests/evaluator/bl-ci-sigterm-hygiene.test.ts");
    const forbidden = [/@\/Fonts\b/, /src\/Fonts\.tsx/, /\bDMSans\b/, /dm-sans/];

    for (const file of files) {
      if (file === selfPath) continue;
      const content = readFileSync(file, "utf8");
      for (const pattern of forbidden) {
        expect(content, `${relative(ROOT, file)} must not match ${pattern}`).not.toMatch(pattern);
      }
    }
  });

  it("keeps AGENT_FEATURE_VERSION unchanged at 9", () => {
    expect(AGENT_FEATURE_VERSION).toBeGreaterThanOrEqual(9);
    expect(MIN_AGENT_FEATURE_VERSION).toBe(9);
  });
});

describe("F003: enrollment success decoupled from deviceName without usedById fallback", () => {
  it("rejects unclaimed enrollments even when deviceName is populated", () => {
    expect(isEnrollmentClaimed({ usedById: null })).toBe(false);
    expect(isEnrollmentClaimed({ usedById: "" })).toBe(false);
    expect(resolveClaimedEnrollment({ usedById: null, deviceName: "My Laptop" })).toBeNull();
    expect(resolveClaimedEnrollment({ usedById: "", deviceName: "My Laptop" })).toBeNull();
  });

  it("resolves claimed enrollments with trimmed names and succeeds with name=null when deviceName is missing or blank", () => {
    expect(resolveClaimedEnrollment({ usedById: "dev_123", deviceName: "  Studio Mac  " })).toEqual({
      deviceId: "dev_123",
      name: "Studio Mac"
    });
    expect(formatEnrollmentSuccessHeading("  Studio Mac  ")).toBe("已连接:Studio Mac");

    for (const blank of [null, "", " ", "\t\n"] as const) {
      const resolved = resolveClaimedEnrollment({ usedById: "dev_secret_id_42", deviceName: blank });
      expect(resolved).toEqual({ deviceId: "dev_secret_id_42", name: null });
      const heading = formatEnrollmentSuccessHeading(resolved?.name);
      expect(heading).toBe("新设备已连接");
      expect(heading).not.toContain("dev_secret_id_42");
    }
    expect(formatEnrollmentSuccessHeading(undefined)).toBe("新设备已连接");
  });

  it("wires EnrollFlowCard to resolveClaimedEnrollment and formatEnrollmentSuccessHeading", () => {
    const cardSrc = readFileSync(join(ROOT, "app/_components/enroll-flow-card.tsx"), "utf8");
    expect(cardSrc).toContain("resolveClaimedEnrollment");
    expect(cardSrc).toContain("formatEnrollmentSuccessHeading");
    expect(cardSrc).not.toMatch(/isEnrollmentClaimed\s*\([^)]*\)\s*&&\s*status\.deviceName/);
  });

  it("removes the tautological unrelatedNewDevice assertion from tests/shared/enrollment-status.test.ts", () => {
    const unitTestSrc = readFileSync(join(ROOT, "tests/shared/enrollment-status.test.ts"), "utf8");
    expect(unitTestSrc).not.toContain("unrelatedNewDevice.deviceId");
  });
});

describe("F004: POST /api/harness/gates removes sig echo while preserving single-channel relay", () => {
  it("omits sig from POST 200 response for both approve and reject while persisting decisionSig", async () => {
    const updateManyMock = vi.fn().mockResolvedValue({ count: 1 });
    const findFirstMock = vi.fn().mockResolvedValue({
      id: "gate-eval-1",
      userId: "user-eval-1",
      gateId: "BL-EVAL-gate",
      decisionAction: null,
      decisionBy: null,
      consumedAt: null
    });
    const signDecisionMock = vi.fn().mockReturnValue("ed25519-sig-secret-value");

    vi.resetModules();
    vi.doMock("@/auth", () => ({
      auth: vi.fn().mockResolvedValue({
        user: { id: "user-eval-1", email: "eval@example.test", name: "Evaluator" }
      })
    }));
    vi.doMock("@/server/db", () => ({
      prisma: {
        harnessGate: {
          findFirst: findFirstMock,
          updateMany: updateManyMock,
          findMany: vi.fn()
        }
      }
    }));
    vi.doMock("@/server/harness-sign", () => ({
      HarnessSigningKeyMissingError: class HarnessSigningKeyMissingError extends Error {},
      signDecision: signDecisionMock
    }));

    const { POST } = await import("../../app/api/harness/gates/route");

    for (const action of ["approve", "reject"] as const) {
      const res = await POST(
        new Request("http://localhost/api/harness/gates", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: "gate-eval-1", action, note: "eval check" })
        }) as never
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toMatchObject({
        ok: true,
        id: "gate-eval-1",
        action,
        by: "eval@example.test",
        note: "eval check",
        pendingRelay: true
      });
      expect("sig" in body).toBe(false);
      expect(Object.keys(body)).not.toContain("sig");
      expect(JSON.stringify(body)).not.toContain("ed25519-sig-secret-value");
    }

    expect(updateManyMock).toHaveBeenCalledTimes(2);
    expect(updateManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          decisionSig: "ed25519-sig-secret-value"
        })
      })
    );
  });

  it("keeps GET /api/harness/decisions as the sole decisionSig relay channel and gate-actions.tsx sig-free", () => {
    const decisionsSrc = readFileSync(join(ROOT, "app/api/harness/decisions/route.ts"), "utf8");
    expect(decisionsSrc).toContain("authenticateDeviceToken");
    expect(decisionsSrc).toContain("sig: g.decisionSig");

    const gateActionsSrc = readFileSync(join(ROOT, "app/harness/gate-actions.tsx"), "utf8");
    expect(gateActionsSrc).not.toMatch(/\.sig\b/);
  });
});
