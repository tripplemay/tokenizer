import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import harnessJson from "../../harness.json";
import { LATEST_FRAMEWORK_VERSION } from "../../src/shared/framework-version";

const ROOT = process.cwd();

function readNormalized(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), "utf8").replace(/\r\n/g, "\n");
}

describe("BL-BRIDGE-DIAGNOSTICS-ALIGN framework sync & registry boundary", () => {
  it("aligns framework/VERSION, harness.json, and LATEST_FRAMEWORK_VERSION cleanly", () => {
    expect(readNormalized("framework/VERSION").trim()).toBe(LATEST_FRAMEWORK_VERSION);
    expect(harnessJson.framework.version).toBe(LATEST_FRAMEWORK_VERSION);
    expect(LATEST_FRAMEWORK_VERSION >= "1.10.2").toBe(true);
  });

  it("maintains byte-for-byte parity between framework/templates and live .claude/dispatch runtime/docs/tests", () => {
    const syncedPaths = [
      "tool-catalog.py",
      "dispatch_common.py",
      "validate-active-return-route.py",
      "agents-registry.schema.json",
      "agents-registry.example.json",
      "transports/vm-bridge-provider.py",
      "transports/session-bridge.py",
      "transports/session_bridge_kimi.py",
      "transports/vm-bridge-worker.py",
      "transports/session-bridge.md",
      "transports/external-bridge-provider.md"
    ];

    for (const rel of syncedPaths) {
      const frameworkCopy = readFileSync(resolve(ROOT, "framework/templates/claude/dispatch", rel));
      const projectCopy = readFileSync(resolve(ROOT, ".claude/dispatch", rel));
      expect(projectCopy.equals(frameworkCopy), `${rel} drifted between framework/ and .claude/dispatch/`).toBe(true);
    }
  });

  it("keeps kimi.local_cli KIMI_CODE_HOME fallback intact while clarifying subagent.bridge boundary", () => {
    const registry = JSON.parse(readNormalized(".agents-registry.json")) as {
      integrations: Array<{
        id: string;
        local_cli?: { sandbox?: { env_set?: Record<string, string> } };
        notes?: string;
      }>;
    };
    const kimi = registry.integrations.find((item) => item.id === "kimi");
    expect(kimi).toBeDefined();
    expect(kimi?.local_cli?.sandbox?.env_set?.KIMI_CODE_HOME).toBe("~/.kimi-code");
    expect(kimi?.notes).toContain("local-cli");
    expect(kimi?.notes).toContain("subagent.bridge");

    if (process.platform !== "win32") {
      const validated = execFileSync(
        "bash",
        [".claude/dispatch/validate-dispatch.sh", "registry", ".agents-registry.json"],
        { cwd: ROOT, encoding: "utf8", env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" } }
      );
      expect(validated).toBeDefined();

      const catalogJson = execFileSync(
        "python3",
        [".claude/dispatch/tool-catalog.py", "catalog", "--registry", ".agents-registry.json", "--adapters", ".claude/dispatch/transports/adapters"],
        { cwd: ROOT, encoding: "utf8", env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" } }
      );
      const catalog = JSON.parse(catalogJson) as {
        roles: Record<string, Array<{ tool: string; invocation: string }>>;
      };
      expect(catalog.roles.planner).toEqual(
        expect.arrayContaining([expect.objectContaining({ tool: "kimi", invocation: "local-cli" })])
      );
    }
  });

  it("embeds identical GUEST_FAILURE_EXIT_CODES (10..25) and D8/D9 atomic terminal-message overwrite across live transports", () => {
    const transportFiles = [
      ".claude/dispatch/transports/session_bridge_kimi.py",
      ".claude/dispatch/transports/session-bridge.py",
      ".claude/dispatch/transports/vm-bridge-worker.py",
      ".claude/dispatch/transports/vm-bridge-provider.py"
    ];
    for (const file of transportFiles) {
      const src = readNormalized(file);
      expect(src).toContain("GUEST_FAILURE_EXIT_CODES");
      expect(src).toContain('"terminal_message_empty": 17');
      expect(src).toContain('"worker_setup_failed": 25');
      expect(src).toContain('FALLBACK_GUEST_FAILURE_CATEGORY = "guest_unit_failed"');
    }

    const kimiDriverSrc = readNormalized(".claude/dispatch/transports/session_bridge_kimi.py");
    expect(kimiDriverSrc).toContain("_assert_safe_overwrite_target");
    expect(kimiDriverSrc).toContain("os.replace(tmp_path, sink)");
    expect(kimiDriverSrc).toContain("st_nlink != 1");

    const providerSrc = readNormalized(".claude/dispatch/transports/vm-bridge-provider.py");
    expect(providerSrc).toContain(
      'RUNNER_NAMES = ("session-bridge.py", "session_bridge_kimi.py", "vm-bridge-worker.py")'
    );
    expect(providerSrc).toContain("def classify_guest_failure_exit_code");
  });
});
