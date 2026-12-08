import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DB_URL = process.env.BACKEND_REVIEW_DB_URL;
const PREFIX = `review-falsify-s3-r2-01-${Date.now()}`;
const USER_ID = `${PREFIX}-user`;
const DEVICE_ID = `${PREFIX}-dev`;
const REPO_NAME = `${PREFIX}-repo`;

let tempHome = "";
let projectsRoot = "";
let repoDir = "";
let deviceBearer = "";
let publicKeyPem = "";
let privateKeyPem = "";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Probe", "-c", "user.email=probe@example.test", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  }).trim();
}

function setupTempHomeAndRepo() {
  tempHome = realpathSync(mkdtempSync(join(tmpdir(), "tokenizer-falsify-s3-r2-01-")));
  projectsRoot = join(tempHome, "projects");
  repoDir = join(projectsRoot, REPO_NAME);
  mkdirSync(join(tempHome, ".tokenizer"), { recursive: true });
  mkdirSync(join(repoDir, ".claude", "console"), { recursive: true });

  writeFileSync(
    join(tempHome, ".tokenizer", "config.json"),
    JSON.stringify({
      serverUrl: "http://localhost",
      projectRoots: [projectsRoot],
      sources: { claude: false, codex: false, opencode: false, aider: false, kimicode: false }
    })
  );
  writeFileSync(join(tempHome, ".tokenizer", "device.json"), JSON.stringify({ id: DEVICE_ID, name: "Probe" }));
  writeFileSync(join(tempHome, ".tokenizer", "credentials.json"), JSON.stringify({ deviceToken: deviceBearer }));

  writeFileSync(join(repoDir, ".claude", "console", "console.pub"), publicKeyPem);
  copyFileSync(
    join(process.cwd(), ".claude", "console", "validate-pending-gate.sh"),
    join(repoDir, ".claude", "console", "validate-pending-gate.sh")
  );
  writeFileSync(join(repoDir, "harness-rules.md"), "# rules\n");
  writeFileSync(
    join(repoDir, "progress.json"),
    JSON.stringify(
      {
        status: "verifying",
        current_sprint: "BL-PROBE-01",
        pending_gate: {
          id: "gate-phase-advance",
          kind: "phase_advance",
          batch: "BL-PROBE-01",
          from_status: "verifying",
          to_status: "done",
          detail: "Approve batch 1",
          evidence: ["docs/test-reports/batch-1-verdict.json"],
          raised_at: "2026-12-01T10:00:00.000Z",
          raised_by: "autodriver",
          decision: null
        }
      },
      null,
      2
    )
  );

  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["remote", "add", "origin", `https://github.com/probe/${REPO_NAME}.git`]);
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "init gate 1"]);
}

describe.skipIf(!DB_URL)("Falsify S3-R2-01: full agent <-> server round-trip", () => {
  beforeAll(async () => {
    if (process.env.DATABASE_URL !== DB_URL) {
      throw new Error("DATABASE_URL must match BACKEND_REVIEW_DB_URL");
    }
    const { privateKey, publicKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { format: "pem", type: "spki" },
      privateKeyEncoding: { format: "pem", type: "pkcs8" }
    });
    privateKeyPem = privateKey;
    publicKeyPem = publicKey;

    const { prisma } = await import("@/server/db");
    const { generateToken, hashToken, tokenPrefix } = await import("@/server/tokens");
    const { AGENT_FEATURE_VERSION } = await import("@/shared/agent-feature-version");
    const { CURRENT_AGENT_RELEASE_VERSION } = await import("@/shared/agent-release-version");

    await prisma.user.deleteMany({ where: { id: USER_ID } });
    await prisma.user.create({
      data: { id: USER_ID, email: `${PREFIX}@example.test`, name: "Probe User" }
    });
    await prisma.device.create({
      data: {
        id: DEVICE_ID,
        userId: USER_ID,
        name: "Probe Device",
        agentReleaseVersion: CURRENT_AGENT_RELEASE_VERSION,
        agentFeatureVersion: AGENT_FEATURE_VERSION
      }
    });
    deviceBearer = generateToken("dtok");
    await prisma.deviceToken.create({
      data: {
        userId: USER_ID,
        deviceId: DEVICE_ID,
        tokenHash: hashToken(deviceBearer),
        prefix: tokenPrefix(deviceBearer)
      }
    });
  });

  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    process.env.HARNESS_CONSOLE_SIGNING_KEY = privateKeyPem;
    setupTempHomeAndRepo();
  });

  afterEach(() => {
    vi.doUnmock("node:os");
    vi.doUnmock("@/auth");
    vi.doUnmock("@/cli/fetch");
    delete process.env.AUTH_RESEND_KEY;
    if (tempHome) {
      rmSync(tempHome, { recursive: true, force: true });
      tempHome = "";
      projectsRoot = "";
      repoDir = "";
    }
  });

  afterAll(async () => {
    delete process.env.HARNESS_CONSOLE_SIGNING_KEY;
    const { prisma } = await import("@/server/db");
    await prisma.user.deleteMany({ where: { id: USER_ID } });
    await prisma.$disconnect();
  });

  it("confirms S3-R2-01 end-to-end through runHarnessSync + validate-pending-gate.sh + Resend email suppression", async () => {
    const authMock = vi.fn().mockResolvedValue({
      user: { id: USER_ID, email: `${PREFIX}@example.test`, name: "Probe User" }
    });
    vi.doMock("@/auth", () => ({ auth: authMock }));
    vi.doMock("node:os", async () => {
      const actual = await vi.importActual<typeof import("node:os")>("node:os");
      return { ...actual, homedir: () => tempHome };
    });

    const { POST: reportPOST } = await import("../../../app/api/harness/report/route");
    const { POST: gatesPOST } = await import("../../../app/api/harness/gates/route");
    const { GET: decisionsGET } = await import("../../../app/api/harness/decisions/route");
    const { GET: modeIntentsRelayGET } = await import("../../../app/api/harness/mode-intents/relay/route");

    let resendEmailsSent = 0;
    const realFetch = globalThis.fetch;
    const resendFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://api.resend.com/emails")) {
        resendEmailsSent += 1;
        return new Response(JSON.stringify({ id: `email-${resendEmailsSent}` }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      return realFetch(input, init);
    });
    process.env.AUTH_RESEND_KEY = "re_probe_dummy";

    vi.doMock("@/cli/fetch", () => ({
      agentFetch: async (url: string, init?: RequestInit) => {
        const parsed = new URL(url);
        const req = new Request(url, init) as never;
        if (parsed.pathname === "/api/harness/report") return reportPOST(req);
        if (parsed.pathname === "/api/harness/decisions") return decisionsGET(req);
        if (parsed.pathname === "/api/harness/mode-intents/relay") return modeIntentsRelayGET(req);
        throw new Error(`Unexpected agentFetch URL: ${url}`);
      }
    }));

    const { readConfig } = await import("@/cli/config");
    const { runHarnessSync } = await import("@/cli/harness");
    const { prisma } = await import("@/server/db");

    const config = readConfig();

    // Tick 1: Agent reports Gate 1 (decision: null). Email notification is sent once.
    const tick1 = await runHarnessSync(config);
    expect(tick1.reported).toBe(1);
    expect(tick1.applied).toBe(0);
    expect(resendEmailsSent).toBe(1);

    const project = await prisma.harnessProject.findUniqueOrThrow({
      where: { deviceId_repoKey: { deviceId: DEVICE_ID, repoKey: `github.com/probe/${REPO_NAME}` } }
    });
    const gateRow = await prisma.harnessGate.findUniqueOrThrow({
      where: { harnessProjectId_gateId: { harnessProjectId: project.id, gateId: "gate-phase-advance" } }
    });
    expect(gateRow.notifiedAt).not.toBeNull();

    // Human approves Gate 1 on the web console.
    const approveRes = await gatesPOST(
      new Request("http://localhost/api/harness/gates", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: gateRow.id, action: "approve", note: "batch 1 ok" })
      }) as never
    );
    expect(approveRes.status).toBe(200);
    const approveBody = (await approveRes.json()) as Record<string, unknown>;
    expect(approveBody).not.toHaveProperty("sig");
    const approvedRow = await prisma.harnessGate.findUniqueOrThrow({ where: { id: gateRow.id } });
    expect(approvedRow.decisionSig).toBeTruthy();
    const oldSig = approvedRow.decisionSig!;

    // Tick 2: Agent reports Gate 1 (still decision: null locally), then pulls and commits decision (relayedAt set, consumedAt still null).
    const tick2 = await runHarnessSync(config);
    expect(tick2.reported).toBe(1);
    expect(tick2.applied).toBe(1);

    const progAfterTick2 = JSON.parse(readFileSync(join(repoDir, "progress.json"), "utf8"));
    expect(progAfterTick2.pending_gate.decision.sig).toBe(oldSig);

    // Within the 60s poll window (before any gate:null report), local workflow consumes Gate 1 and raises Gate 2 with the same gateId and newer raised_at.
    writeFileSync(
      join(repoDir, "progress.json"),
      JSON.stringify(
        {
          status: "verifying",
          current_sprint: "BL-PROBE-02",
          pending_gate: {
            id: "gate-phase-advance",
            kind: "phase_advance",
            batch: "BL-PROBE-02",
            from_status: "verifying",
            to_status: "done",
            detail: "Approve batch 2 (brand new gate)",
            evidence: ["docs/test-reports/batch-2-verdict.json"],
            raised_at: "2026-12-01T10:01:30.000Z",
            raised_by: "autodriver",
            decision: null
          }
        },
        null,
        2
      )
    );
    git(repoDir, ["add", "--", "progress.json"]);
    git(repoDir, ["commit", "-m", "chore: consume gate 1 and raise gate 2"]);

    // Tick 3: Agent reports Gate 2 (so gate is NOT null), then pulls decisions in the SAME runHarnessSync tick!
    const tick3 = await runHarnessSync(config);
    expect(tick3.reported).toBe(1);
    expect(tick3.applied).toBe(1);

    // No email was sent for Gate 2!
    expect(resendEmailsSent).toBe(1);

    // Local progress.json for Gate 2 now has Gate 1's stale decision committed!
    const progAfterTick3 = JSON.parse(readFileSync(join(repoDir, "progress.json"), "utf8"));
    expect(progAfterTick3.pending_gate.detail).toBe("Approve batch 2 (brand new gate)");
    expect(progAfterTick3.pending_gate.raised_at).toBe("2026-12-01T10:01:30.000Z");
    expect(progAfterTick3.pending_gate.decision).not.toBeNull();
    expect(progAfterTick3.pending_gate.decision.action).toBe("approve");
    expect(progAfterTick3.pending_gate.decision.sig).toBe(oldSig);

    // Local repo validator (schema + guard) accepts the replayed stale approval!
    const schemaOut = execFileSync("bash", [".claude/console/validate-pending-gate.sh", "schema", "progress.json"], {
      cwd: repoDir,
      encoding: "utf8"
    });
    const guardOut = execFileSync("bash", [".claude/console/validate-pending-gate.sh", "guard", "progress.json"], {
      cwd: repoDir,
      encoding: "utf8"
    });
    expect(schemaOut).toContain("已批准");
    expect(guardOut).toContain("decision 签名有效");

    resendFetchSpy.mockRestore();
  });
});
