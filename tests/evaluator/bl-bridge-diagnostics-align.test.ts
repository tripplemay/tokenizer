/**
 * Independent Evaluator adversarial probe suite for BL-BRIDGE-DIAGNOSTICS-ALIGN (F005).
 *
 * All assertions are CRLF-normalized (.replace(/\r\n/g, "\n")) and shallow-clone-safe
 * (zero reliance on deep git history). Live Python transport behavior is exercised
 * directly against .claude/dispatch/transports/ via python3 subprocesses.
 */

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import harnessJson from "../../harness.json";
import {
  AGENT_FEATURE_VERSION,
  MIN_AGENT_FEATURE_VERSION
} from "../../src/shared/agent-feature-version";
import agentReleases from "../../src/shared/agent-releases.json";
import { LATEST_FRAMEWORK_VERSION } from "../../src/shared/framework-version";

const ROOT = process.cwd();

const EXPECTED_FAILURE_EXIT_CODES: Record<string, number> = {
  acp_process_error: 10,
  acp_protocol_error: 11,
  acp_prompt_incomplete: 12,
  acp_swarm_disallowed: 13,
  acp_agent_call_missing: 14,
  acp_agent_binding_mismatch: 15,
  acp_child_incomplete: 16,
  terminal_message_empty: 17,
  terminal_message_too_large: 18,
  terminal_message_write_failed: 19,
  artifact_missing: 20,
  artifact_binding_invalid: 21,
  worker_timeout: 22,
  worker_cancelled: 23,
  receipt_validation_failed: 24,
  worker_setup_failed: 25
};

function readNormalized(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), "utf8").replace(/\r\n/g, "\n");
}

function listFilesRecursively(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...listFilesRecursively(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

function runPythonProbe(script: string, args: string[] = []): string {
  return execFileSync("python3", ["-I", "-", ...args], {
    cwd: ROOT,
    input: script,
    encoding: "utf8"
  });
}

describe("BL-BRIDGE-DIAGNOSTICS-ALIGN Evaluator Adversarial Probes", () => {
  it.skipIf(process.platform === "win32")("verifies identical 16-entry GUEST_FAILURE_EXIT_CODES (10..25), fallback enum, and 3-file RUNNER_NAMES across all 4 live transports under python3 -I", () => {
    const out = runPythonProbe(`
import importlib.util, json, pathlib, sys

root = pathlib.Path(sys.argv[1])
transports = root / ".claude" / "dispatch" / "transports"
files = [
    ("kimi", transports / "session_bridge_kimi.py"),
    ("bridge", transports / "session-bridge.py"),
    ("worker", transports / "vm-bridge-worker.py"),
    ("provider", transports / "vm-bridge-provider.py"),
]

results = {}
for name, path in files:
    spec = importlib.util.spec_from_file_location(f"eval_probe_{name}", path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    entry = {
        "codes": mod.GUEST_FAILURE_EXIT_CODES,
        "by_code": mod.GUEST_FAILURE_CATEGORY_BY_EXIT_CODE,
        "fallback": mod.FALLBACK_GUEST_FAILURE_CATEGORY,
    }
    if name == "provider":
        entry["runner_names"] = list(mod.RUNNER_NAMES)
    results[name] = entry

print(json.dumps(results))
`, [ROOT]);

    const parsed = JSON.parse(out) as Record<
      string,
      {
        codes: Record<string, number>;
        by_code: Record<string, string>;
        fallback: string;
        runner_names?: string[];
      }
    >;

    for (const key of ["kimi", "bridge", "worker", "provider"]) {
      expect(parsed[key].codes).toEqual(EXPECTED_FAILURE_EXIT_CODES);
      expect(parsed[key].fallback).toBe("guest_unit_failed");
      expect(Object.keys(parsed[key].codes)).toHaveLength(16);
      for (const [cat, code] of Object.entries(EXPECTED_FAILURE_EXIT_CODES)) {
        expect(parsed[key].by_code[String(code)]).toBe(cat);
      }
    }
    expect(parsed.provider.runner_names).toEqual([
      "session-bridge.py",
      "session_bridge_kimi.py",
      "vm-bridge-worker.py"
    ]);
  });

  it.skipIf(process.platform === "win32")("proves _guest_restricted_unit maps only integer exit codes (10..25 & unknown fallback) and never leaks guest stdout/stderr/secrets/prompts", () => {
    const out = runPythonProbe(`
import importlib.util, json, pathlib, subprocess, sys
from unittest import mock

root = pathlib.Path(sys.argv[1])
provider_path = root / ".claude" / "dispatch" / "transports" / "vm-bridge-provider.py"
spec = importlib.util.spec_from_file_location("eval_probe_provider_leak", provider_path)
assert spec and spec.loader
provider = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = provider
spec.loader.exec_module(provider)

cfg = provider.ProviderConfiguration(
    contract={},
    contract_sha256="a" * 64,
    executable=pathlib.Path("/usr/bin/true"),
    profile="harness-vm-v1",
    profile_config=pathlib.Path("/tmp/lima.yaml"),
    image=pathlib.Path("/tmp/image.img"),
    image_sha256="b" * 64,
    image_location="https://example.invalid/ubuntu.img",
    cli_bundle=pathlib.Path("/tmp/bundle.tar.gz"),
    cli_bundle_sha256="c" * 64,
    broker_policy=pathlib.Path("/tmp/policy.json"),
    broker_policy_sha256="d" * 64,
)

toxic_secrets = [
    "SENSITIVE_GUEST_STDOUT_PAYLOAD",
    "SENSITIVE_GUEST_STDERR_PAYLOAD",
    "sk-live-secret-token-9999",
    "HARNESS_PROVIDER_BROKER_LEASE=secret-lease-value",
    "/Users/victim/.kimi-code/credentials/kimi-code.json",
    "SECRET_USER_PROMPT_BODY",
]

cases = list(range(10, 26)) + [1, 2, 127, 137, 255]
observed = {}
for code in cases:
    completed = subprocess.CompletedProcess(
        args=["limactl"],
        returncode=code,
        stdout=(" ".join(toxic_secrets[:3]) + "\\n" + toxic_secrets[5]).encode("utf-8"),
        stderr=(toxic_secrets[1] + " " + toxic_secrets[3] + " " + toxic_secrets[4]).encode("utf-8"),
    )
    with mock.patch.object(provider, "_run_vm", return_value=completed):
        try:
            provider._guest_restricted_unit(
                cfg,
                guest_root="/var/lib/harness-vm-v1/jobs/" + ("0" * 32),
                unit="eval-probe-unit",
                timeout=30,
                environment={"LANG": "C.UTF-8"},
                program=["/usr/bin/python3", "-I", "/usr/bin/true"],
                network_host=None,
                root_supervisor=False,
            )
            raise AssertionError(f"Expected ProviderError for exit code {code}")
        except provider.ProviderError as exc:
            msg = str(exc)
            rep = repr(exc)
            for secret in toxic_secrets:
                assert secret not in msg, f"Leaked {secret} in str(exc) for code {code}: {msg}"
                assert secret not in rep, f"Leaked {secret} in repr(exc) for code {code}: {rep}"
            observed[str(code)] = {
                "category": exc.failure_category,
                "message": msg,
            }

# Also verify returncode == 0 passes without raising and returns stdout to internal caller
ok_completed = subprocess.CompletedProcess(args=["limactl"], returncode=0, stdout=b"ok-bytes", stderr=b"")
with mock.patch.object(provider, "_run_vm", return_value=ok_completed):
    ok_res = provider._guest_restricted_unit(
        cfg,
        guest_root="/var/lib/harness-vm-v1/jobs/" + ("0" * 32),
        unit="eval-probe-unit-ok",
        timeout=30,
        environment={"LANG": "C.UTF-8"},
        program=["/usr/bin/python3", "-I", "/usr/bin/true"],
        network_host=None,
        root_supervisor=False,
    )
    assert ok_res.returncode == 0

print(json.dumps(observed))
`, [ROOT]);

    const observed = JSON.parse(out) as Record<string, { category: string; message: string }>;
    for (const [cat, code] of Object.entries(EXPECTED_FAILURE_EXIT_CODES)) {
      expect(observed[String(code)]).toEqual({
        category: cat,
        message: `VM restricted provider unit failed (${cat})`
      });
    }
    for (const unknownCode of [1, 2, 127, 137, 255]) {
      expect(observed[String(unknownCode)]).toEqual({
        category: "guest_unit_failed",
        message: "VM restricted provider unit failed (guest_unit_failed)"
      });
    }
  });

  it.skipIf(process.platform === "win32")("proves _materialize_terminal_message & run_acp_native_agent perform D9 regular-file atomic overwrite and fail-closed on symlink, hardlink, dir, FIFO, empty, and >1MiB", () => {
    const out = runPythonProbe(`
import importlib.util, io, json, os, pathlib, stat, sys, tempfile

root = pathlib.Path(sys.argv[1])
kimi_path = root / ".claude" / "dispatch" / "transports" / "session_bridge_kimi.py"
spec = importlib.util.spec_from_file_location("eval_probe_kimi_d9", kimi_path)
assert spec and spec.loader
kimi = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = kimi
spec.loader.exec_module(kimi)

def chunk(text):
    return {
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": {"type": "text", "text": text},
            },
        },
    }

report = {}
with tempfile.TemporaryDirectory(prefix="eval-d9-") as tmp:
    base = pathlib.Path(tmp)

    # 1. Fresh creation with multi-chunk UTF-8 text -> 0600, st_nlink==1, no .tmp leftovers
    fresh = base / "nested" / "fresh.md"
    kimi._materialize_terminal_message(fresh, [chunk("Hello "), chunk("D9 世界")], "s1")
    assert fresh.read_text(encoding="utf-8") == "Hello D9 世界"
    assert stat.S_IMODE(fresh.lstat().st_mode) == 0o600
    assert fresh.lstat().st_nlink == 1
    assert [p.name for p in fresh.parent.iterdir()] == ["fresh.md"]
    report["fresh"] = "ok"

    # 2. Regular single-link overwrite (D9): pre-existing 0644 file replaced atomically with new inode & 0600
    reg = base / "regular.md"
    reg.write_text("stale-baseline-content", encoding="utf-8")
    os.chmod(reg, 0o644)
    old_ino = reg.lstat().st_ino
    kimi._materialize_terminal_message(reg, [chunk("atomically-replaced")], "s1")
    assert reg.read_text(encoding="utf-8") == "atomically-replaced"
    assert stat.S_IMODE(reg.lstat().st_mode) == 0o600
    assert reg.lstat().st_nlink == 1
    assert reg.lstat().st_ino != old_ino
    assert [p.name for p in base.iterdir() if p.name.endswith(".tmp")] == []
    report["regular_overwrite"] = "ok"

    # 3. Symlink fail-closed
    victim = base / "victim.txt"
    victim.write_text("VICTIM_INTACT", encoding="utf-8")
    sym = base / "sym.md"
    os.symlink(victim, sym)
    try:
        kimi._materialize_terminal_message(sym, [chunk("exploit")], "s1")
        raise AssertionError("symlink overwrite should fail")
    except kimi.KimiBridgeError as exc:
        assert exc.category == "terminal_message_write_failed"
    assert victim.read_text(encoding="utf-8") == "VICTIM_INTACT"
    assert sym.is_symlink()
    report["symlink_blocked"] = "ok"

    # 4. Multi-link hardlink (st_nlink == 2) fail-closed
    linked_orig = base / "linked_orig.txt"
    linked_orig.write_text("HARDLINK_INTACT", encoding="utf-8")
    hard = base / "hard.md"
    os.link(linked_orig, hard)
    assert hard.lstat().st_nlink == 2
    try:
        kimi._materialize_terminal_message(hard, [chunk("exploit")], "s1")
        raise AssertionError("hardlink overwrite should fail")
    except kimi.KimiBridgeError as exc:
        assert exc.category == "terminal_message_write_failed"
    assert linked_orig.read_text(encoding="utf-8") == "HARDLINK_INTACT"
    assert hard.read_text(encoding="utf-8") == "HARDLINK_INTACT"
    report["hardlink_blocked"] = "ok"

    # 5. Directory fail-closed
    d = base / "dir.md"
    d.mkdir()
    try:
        kimi._materialize_terminal_message(d, [chunk("exploit")], "s1")
        raise AssertionError("directory overwrite should fail")
    except kimi.KimiBridgeError as exc:
        assert exc.category == "terminal_message_write_failed"
    assert d.is_dir()
    report["dir_blocked"] = "ok"

    # 6. FIFO fail-closed
    fifo = base / "fifo.md"
    os.mkfifo(fifo)
    try:
        kimi._materialize_terminal_message(fifo, [chunk("exploit")], "s1")
        raise AssertionError("FIFO overwrite should fail")
    except kimi.KimiBridgeError as exc:
        assert exc.category == "terminal_message_write_failed"
    assert stat.S_ISFIFO(fifo.lstat().st_mode)
    report["fifo_blocked"] = "ok"

    # 7. Symlinked parent directory fail-closed
    real_parent = base / "real_parent"
    real_parent.mkdir()
    sym_parent = base / "sym_parent"
    os.symlink(real_parent, sym_parent)
    try:
        kimi._materialize_terminal_message(sym_parent / "plan.md", [chunk("exploit")], "s1")
        raise AssertionError("symlinked parent should fail")
    except kimi.KimiBridgeError as exc:
        assert exc.category == "terminal_message_write_failed"
    assert list(real_parent.iterdir()) == []
    report["symlink_parent_blocked"] = "ok"

    # 8. Empty & oversized (>1MiB) do not overwrite existing regular file
    guarded = base / "guarded.md"
    guarded.write_text("KEEP_ME", encoding="utf-8")
    for bad_text, expected_cat in [("   \\n\\t ", "terminal_message_empty"), ("A" * (1024 * 1024 + 1), "terminal_message_too_large")]:
        try:
            kimi._materialize_terminal_message(guarded, [chunk(bad_text)], "s1")
            raise AssertionError(f"Expected {expected_cat}")
        except kimi.KimiBridgeError as exc:
            assert exc.category == expected_cat
        assert guarded.read_text(encoding="utf-8") == "KEEP_ME"
    report["empty_and_oversized"] = "ok"

    # 9. End-to-end run_acp_native_agent overwrites regular deliverable_sink & keeps receipt digest-only
    nonce = "abcdef0123456789abcdef0123456789"
    acp_msgs = [
        {"jsonrpc": "2.0", "id": 1, "result": {"protocolVersion": 1}},
        {"jsonrpc": "2.0", "id": 2, "result": {"sessionId": "s1"}},
        {"jsonrpc": "2.0", "id": 3, "result": {}},
        {"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s1", "update": {"sessionUpdate": "tool_call", "toolCallId": "c1", "status": "pending", "title": "Agent"}}},
        {"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s1", "update": {"sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "in_progress", "rawInput": {"description": f"harness-child:{nonce}", "subagent_type": "plan"}}}},
        {"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s1", "update": {"sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "completed"}}},
        chunk("E2E_D9_FINAL_TEXT"),
        {"jsonrpc": "2.0", "id": 4, "result": {"stopReason": "end_turn"}},
    ]
    class FakeStdin(io.StringIO):
        def close(self): pass
    class FakeProc:
        def __init__(self, msgs):
            self.stdin = FakeStdin()
            self.stdout = io.StringIO("".join(json.dumps(m) + "\\n" for m in msgs))
            self.stderr = io.StringIO("")
            self.returncode = None
            self.pid = 999999
        def poll(self): return self.returncode
        def terminate(self): self.returncode = 0
        def kill(self): self.returncode = -9
        def wait(self, timeout=None):
            if self.returncode is None: self.returncode = 0
            return self.returncode
    wroot = base / "wroot"
    whome = base / "whome"
    wtmp = base / "wtmp"
    for dpath in (wroot, whome, wtmp): dpath.mkdir()
    e2e_sink = base / "e2e-plan.md"
    e2e_sink.write_text("OLD_PLAN", encoding="utf-8")
    receipt = kimi.run_acp_native_agent(
        ["fake-kimi", "acp"],
        str(base),
        "secret-prompt-never-leaked",
        nonce,
        "plan",
        5,
        popen=lambda *a, **kw: FakeProc(acp_msgs),
        worker_env={"HOME": str(whome), "TMPDIR": str(wtmp)},
        worker_state_root=wroot,
        provider_owns_cleanup=True,
        deliverable_sink=e2e_sink,
    )
    assert e2e_sink.read_text(encoding="utf-8") == "E2E_D9_FINAL_TEXT"
    assert "E2E_D9_FINAL_TEXT" not in json.dumps(receipt)
    assert "secret-prompt-never-leaked" not in json.dumps(receipt)
    report["e2e_acp_d9"] = "ok"

    # Zero leftover .tmp files anywhere in base
    leftovers = [str(p) for p in base.rglob("*.tmp")]
    assert leftovers == [], f"Leftover temp files: {leftovers}"

print(json.dumps(report))
`, [ROOT]);

    expect(JSON.parse(out)).toEqual({
      fresh: "ok",
      regular_overwrite: "ok",
      symlink_blocked: "ok",
      hardlink_blocked: "ok",
      dir_blocked: "ok",
      fifo_blocked: "ok",
      symlink_parent_blocked: "ok",
      empty_and_oversized: "ok",
      e2e_acp_d9: "ok"
    });
  });

  it("verifies documentation, schema, registry boundary, framework parity, and untouched product boundaries (shallow-clone-safe)", () => {
    const sessionBridgeDoc = readNormalized(".claude/dispatch/transports/session-bridge.md");
    expect(sessionBridgeDoc).not.toMatch(/maps Planner to native [`']?coder[`']?/i);
    expect(sessionBridgeDoc).toContain("maps Planner to native `plan`");
    expect(sessionBridgeDoc).toContain("Deliverable Overwrite Semantics (D8 / D9 Alignment)");
    expect(sessionBridgeDoc).toContain("terminal_message_write_failed");
    expect(sessionBridgeDoc).toContain("guest_unit_failed");
    expect(sessionBridgeDoc).toContain("local_cli.sandbox");

    const providerDoc = readNormalized(".claude/dispatch/transports/external-bridge-provider.md");
    expect(providerDoc).toContain("Bounded Guest Failure Taxonomy & Registry Boundary");
    expect(providerDoc).toContain("10..25");
    expect(providerDoc).toContain("guest_unit_failed");
    expect(providerDoc).toContain("local_cli.sandbox");

    const schemaDoc = readNormalized(".claude/dispatch/agents-registry.schema.json");
    expect(schemaDoc).toContain("Local-cli fallback sandbox configuration only; subagent.bridge (vm-v1) ignores this block.");
    expect(schemaDoc).toContain("KIMI_CODE_HOME");

    const exampleDoc = readNormalized(".claude/dispatch/agents-registry.example.json");
    expect(exampleDoc).toContain("local_cli.sandbox (including env_set.KIMI_CODE_HOME) applies only to local-cli fallback; subagent.bridge (vm-v1) never reads it.");

    const registry = JSON.parse(readNormalized(".agents-registry.json")) as {
      integrations: Array<{
        id: string;
        local_cli?: { sandbox?: { env_set?: Record<string, string> } };
        notes?: string;
      }>;
    };
    const kimi = registry.integrations.find((item) => item.id === "kimi");
    expect(kimi?.local_cli?.sandbox?.env_set?.KIMI_CODE_HOME).toBe("~/.kimi-code");
    expect(kimi?.notes).toContain("local_cli.sandbox");
    expect(kimi?.notes).toContain("subagent.bridge (vm-v1) provider never reads local_cli.sandbox");

    // Parity across all framework/templates/claude/dispatch files (excluding project-customized codex.json)
    const fwDir = resolve(ROOT, "framework/templates/claude/dispatch");
    const liveDir = resolve(ROOT, ".claude/dispatch");
    const fwFiles = listFilesRecursively(fwDir);
    expect(fwFiles.length).toBeGreaterThanOrEqual(55);
    for (const fwFile of fwFiles) {
      const rel = relative(fwDir, fwFile).replace(/\\/g, "/");
      if (rel === "transports/adapters/codex.json") continue;
      const liveFile = resolve(liveDir, rel);
      const fwNorm = readFileSync(fwFile, "utf8").replace(/\r\n/g, "\n");
      const liveNorm = readFileSync(liveFile, "utf8").replace(/\r\n/g, "\n");
      expect(liveNorm, `Drift detected in ${rel}`).toBe(fwNorm);
    }

    // Version lineage and compatibility floor
    expect(readNormalized("framework/VERSION").trim()).toBe(LATEST_FRAMEWORK_VERSION);
    expect(harnessJson.framework.version).toBe(LATEST_FRAMEWORK_VERSION);
    expect(AGENT_FEATURE_VERSION).toBeGreaterThanOrEqual(10);
    expect(MIN_AGENT_FEATURE_VERSION).toBe(9);
    expect(agentReleases.releases.some((r) => r.version === "1.8.0" && r.agent_feature_version === 10)).toBe(true);
    const latestRelease = agentReleases.releases.at(-1);
    expect(latestRelease?.agent_feature_version).toBe(AGENT_FEATURE_VERSION);
  });
});
