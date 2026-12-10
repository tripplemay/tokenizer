#!/usr/bin/env python3
"""Regression tests for validate-steering.sh (schema, guard, hook fail-closed checks)."""

from __future__ import annotations

import base64
import copy
import json
import os
import pathlib
import subprocess
import tempfile
import unittest


HERE = pathlib.Path(__file__).resolve().parent
VALIDATOR = HERE / "validate-steering.sh"


def find_openssl() -> str:
    for candidate in (
        os.environ.get("HARNESS_OPENSSL"),
        "/opt/homebrew/bin/openssl",
        "/opt/homebrew/opt/openssl@3/bin/openssl",
        "/usr/local/bin/openssl",
        "/usr/local/opt/openssl@3/bin/openssl",
        "openssl",
    ):
        if not candidate:
            continue
        try:
            probe = subprocess.run(
                [candidate, "list", "-public-key-algorithms"],
                capture_output=True,
                text=True,
            )
        except FileNotFoundError:
            continue
        if probe.returncode == 0 and "ED25519" in probe.stdout.upper():
            return candidate
    raise unittest.SkipTest("test requires an Ed25519-capable OpenSSL 3")


def canonical(directive: dict) -> bytes:
    payload = {key: value for key, value in directive.items() if key != "sig"}
    return json.dumps(
        payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    ).encode("utf-8")


class SteeringValidatorTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="steering-test-")
        self.root = pathlib.Path(self.tmp.name)
        self.openssl = find_openssl()

        self.repo = self.root / "repo"
        self.console = self.repo / ".claude" / "console"
        self.console.mkdir(parents=True)
        subprocess.run(["git", "init", "-q", str(self.repo)], check=True)
        subprocess.run(
            ["git", "-C", str(self.repo), "remote", "add", "origin", "git@github.com:example/sample.git"],
            check=True,
        )

        self.private_key = self.root / "console.key"
        self.public_key = self.console / "console.pub"
        subprocess.run(
            [self.openssl, "genpkey", "-algorithm", "Ed25519", "-out", str(self.private_key)],
            check=True,
            capture_output=True,
        )
        subprocess.run(
            [self.openssl, "pkey", "-in", str(self.private_key), "-pubout", "-out", str(self.public_key)],
            check=True,
            capture_output=True,
        )

        self.validator = self.console / "validate-steering.sh"
        self.validator.write_bytes(VALIDATOR.read_bytes())
        self.validator.chmod(0o755)
        self.steering_path = self.console / "steering.json"

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def sign_directive(self, overrides: dict | None = None) -> dict:
        directive = {
            "schema_version": 1,
            "directive_id": "dir-001",
            "project_id": "proj-001",
            "repo_key": "github.com/example/sample",
            "kind": "pause",
            "target_batch": "BL-STEERING-V1",
            "reason": "中文原因：暂停等待人工检查",
            "issuer": "operator@example.invalid",
            "issued_at": "2026-12-10T00:00:00Z",
            "expires_at": "2126-01-01T00:00:00Z",
            "nonce": "nonce-12345678",
        }
        if overrides:
            directive.update(overrides)
        pay = self.root / "payload.bin"
        sig = self.root / "sig.bin"
        pay.write_bytes(canonical(directive))
        subprocess.run(
            [
                self.openssl,
                "pkeyutl",
                "-sign",
                "-inkey",
                str(self.private_key),
                "-rawin",
                "-in",
                str(pay),
                "-out",
                str(sig),
            ],
            check=True,
            capture_output=True,
        )
        directive["sig"] = base64.b64encode(sig.read_bytes()).decode("ascii")
        return directive

    def run_validator(self, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["bash", str(self.validator), *args],
            cwd=self.repo,
            capture_output=True,
            text=True,
            env={**os.environ, "HARNESS_OPENSSL": self.openssl},
        )

    def test_valid_directives_pass_schema_guard_and_hook(self) -> None:
        for kind in ("pause", "cancel", "note"):
            directive = self.sign_directive({"kind": kind, "directive_id": f"dir-{kind}"})
            self.steering_path.write_text(json.dumps(directive, ensure_ascii=False), encoding="utf-8")
            self.assertEqual(self.run_validator("schema", str(self.steering_path)).returncode, 0)
            res = self.run_validator("guard", str(self.steering_path), str(self.public_key), "--repo-root", str(self.repo))
            self.assertEqual(res.returncode, 0, res.stderr)
            hook_res = self.run_validator("hook")
            self.assertEqual(hook_res.returncode, 0, hook_res.stderr)

    def test_hook_without_file_passes(self) -> None:
        res = self.run_validator("hook")
        self.assertEqual(res.returncode, 0, res.stderr)

    def test_tampered_reason_fails_closed(self) -> None:
        directive = self.sign_directive()
        tampered = copy.deepcopy(directive)
        tampered["reason"] = "tampered reason"
        self.steering_path.write_text(json.dumps(tampered, ensure_ascii=False), encoding="utf-8")
        res = self.run_validator("guard", str(self.steering_path), str(self.public_key), "--repo-root", str(self.repo))
        self.assertEqual(res.returncode, 2)

    def test_expired_directive_fails_closed(self) -> None:
        directive = self.sign_directive({"issued_at": "2020-01-01T00:00:00Z", "expires_at": "2020-01-02T00:00:00Z"})
        self.steering_path.write_text(json.dumps(directive, ensure_ascii=False), encoding="utf-8")
        res = self.run_validator("guard", str(self.steering_path), str(self.public_key), "--repo-root", str(self.repo))
        self.assertEqual(res.returncode, 2)
        self.assertIn("过期", res.stderr)

    def test_repo_key_mismatch_fails_closed(self) -> None:
        directive = self.sign_directive({"repo_key": "github.com/other/repo"})
        self.steering_path.write_text(json.dumps(directive, ensure_ascii=False), encoding="utf-8")
        res = self.run_validator("guard", str(self.steering_path), str(self.public_key), "--repo-root", str(self.repo))
        self.assertEqual(res.returncode, 2)
        self.assertIn("不匹配", res.stderr)

    def test_missing_pub_or_symlink_fails_closed(self) -> None:
        directive = self.sign_directive()
        real = self.root / "real.json"
        real.write_text(json.dumps(directive, ensure_ascii=False), encoding="utf-8")
        self.steering_path.symlink_to(real)
        self.assertEqual(self.run_validator("hook").returncode, 2)
        self.steering_path.unlink()
        self.steering_path.write_text(json.dumps(directive, ensure_ascii=False), encoding="utf-8")
        self.public_key.unlink()
        self.assertEqual(self.run_validator("hook").returncode, 2)

    def test_hook_stdin_file_path_scoping(self) -> None:
        expired = self.sign_directive({"issued_at": "2020-01-01T00:00:00Z", "expires_at": "2020-01-02T00:00:00Z"})
        self.steering_path.write_text(json.dumps(expired, ensure_ascii=False), encoding="utf-8")
        unrelated = subprocess.run(
            ["bash", str(self.validator), "hook"],
            cwd=self.repo,
            input=json.dumps({"tool_input": {"file_path": "src/index.ts"}}),
            capture_output=True,
            text=True,
            env={**os.environ, "HARNESS_OPENSSL": self.openssl},
        )
        self.assertEqual(unrelated.returncode, 0, unrelated.stderr)

        targeted = subprocess.run(
            ["bash", str(self.validator), "hook"],
            cwd=self.repo,
            input=json.dumps({"tool_input": {"file_path": ".claude/console/steering.json"}}),
            capture_output=True,
            text=True,
            env={**os.environ, "HARNESS_OPENSSL": self.openssl},
        )
        self.assertEqual(targeted.returncode, 2)


if __name__ == "__main__":
    unittest.main(verbosity=1)
