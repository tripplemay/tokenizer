#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MANIFEST_PATH="$ROOT_DIR/src/shared/agent-releases.json"

usage() {
  cat <<'EOF'
Usage:
  scripts/release-agent.sh --dry-run
  scripts/release-agent.sh --backfill <version> <40-hex-commit-sha>

Two-step tag + commit-anchor release helper for Tokenizer Agent:
  Step 1 (Release commit A):
    1. Add release entry <version> to src/shared/agent-releases.json (without commit field).
    2. Commit and tag annotated `agent/v<version>` on Commit A.
  Step 2 (Backfill commit B):
    3. Run `scripts/release-agent.sh --backfill <version> "$(git rev-parse agent/v<version>^{commit})"`
    4. Commit the backfilled anchor on Commit B and push `main` + `agent/v<version>`.
EOF
}

if [ "$#" -lt 1 ]; then
  usage >&2
  exit 1
fi

case "$1" in
  -h|--help)
    usage
    exit 0
    ;;
  --dry-run)
    LATEST_INFO="$(node -e '
      const fs = require("fs");
      const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const last = m.releases[m.releases.length - 1];
      console.log(JSON.stringify({ version: last.version, fv: last.agent_feature_version, commit: last.commit || null }));
    ' "$MANIFEST_PATH")"
    VERSION="$(node -e 'console.log(JSON.parse(process.argv[1]).version)' "$LATEST_INFO")"
    COMMIT="$(node -e 'console.log(JSON.parse(process.argv[1]).commit || "none")' "$LATEST_INFO")"
    echo "[dry-run] Manifest: $MANIFEST_PATH"
    echo "[dry-run] Latest release: $VERSION (tag: agent/v$VERSION, commit anchor: $COMMIT)"
    echo "[dry-run] Two-step release plan:"
    echo "  1. Commit A: add release entry <semver> without 'commit' field; tag agent/v<semver> on Commit A"
    echo "     git -c core.fileMode=false tag -a agent/v$VERSION -m \"Agent release v$VERSION\""
    echo "  2. Commit B: backfill exact Commit A SHA into agent-releases.json (avoids self-referencing hash)"
    echo "     scripts/release-agent.sh --backfill $VERSION <40-hex-sha>"
    echo "  3. Verify 'git rev-parse agent/v$VERSION^{commit}' matches latest.commit, then push main and tag agent/v$VERSION."
    exit 0
    ;;
  --backfill)
    if [ "$#" -ne 3 ]; then
      usage >&2
      exit 1
    fi
    TARGET_VERSION="$2"
    TARGET_COMMIT="$3"
    if ! printf '%s' "$TARGET_COMMIT" | grep -Eq '^[0-9a-fA-F]{40}$'; then
      echo "Error: commit must be a 40-hex SHA, got: $TARGET_COMMIT" >&2
      exit 1
    fi
    node -e '
      const fs = require("fs");
      const [file, ver, sha] = process.argv.slice(1);
      const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
      const entry = manifest.releases.find((r) => r.version === ver);
      if (!entry) {
        console.error(`Release version ${ver} not found in ${file}`);
        process.exit(1);
      }
      entry.commit = sha.toLowerCase();
      fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n", "utf8");
      console.log(`Updated ${ver} commit anchor to ${entry.commit}`);
    ' "$MANIFEST_PATH" "$TARGET_VERSION" "$TARGET_COMMIT"
    ;;
  *)
    usage >&2
    exit 1
    ;;
esac
