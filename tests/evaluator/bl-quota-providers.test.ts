import * as React from "react";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { createTranslator } from "next-intl";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createKimiCodeProvider,
  mapKimiUsagesToSnapshots,
  readKimiCodeAuth,
  readKimiCodeConfig,
  resolveKimiCodeHome,
  resolveKimiCodeUsagesUrl,
} from "@/quota/kimi-code";
import { runConfiguredProviders } from "@/quota/registry";
import type { QuotaLatestProvider } from "@/server/quota";
import { AGENT_FEATURE_VERSION, MIN_AGENT_FEATURE_VERSION } from "@/shared/agent-feature-version";
import {
  MAX_QUOTA_BATCH_SNAPSHOTS,
  MAX_QUOTA_RAW_JSON_BYTES,
  parseQuotaSnapshotBatchBody,
} from "@/shared/quota-batch";
import { summarizeProviderQuota } from "@/shared/quota-presentation";
import {
  computePoolEquivalentEstimate,
  EQUIVALENT_PROVIDER_ORDER,
  EQUIVALENT_PROVIDER_SPECS,
  selectPoolCandidateIntervals,
  type QuotaHistoryPoint,
} from "@/shared/subscription-equivalent";

const tempDirs: string[] = [];

function makeTempDir(prefix = "bl-quota-eval-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.eval-sig`;
}

function flattenKeys(node: Record<string, unknown>, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(node).sort()) {
    const val = node[key];
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof val === "string") {
      out[path] = val;
    } else if (val && typeof val === "object" && !Array.isArray(val)) {
      Object.assign(out, flattenKeys(val as Record<string, unknown>, path));
    }
  }
  return out;
}

function extractPlaceholders(value: string): string[] {
  return [...(value.match(/\{[^}]+\}/g) ?? [])].sort();
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.doUnmock("@/cli/fetch");
  vi.doUnmock("@/server/auth");
  vi.doUnmock("@/server/db");
  vi.doUnmock("@/server/fresh-cache");
  vi.doUnmock("@/server/model-prices");
  vi.doUnmock("@/server/quota");
  vi.doUnmock("@/server/timezone");
  vi.doUnmock("next-intl/server");
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("BL-QUOTA-PROVIDERS Independent Evaluator Probes", () => {
  describe("0. Redlines & structural invariants (shallow-clone safe)", () => {
    it("keeps AGENT_FEATURE_VERSION and MIN_AGENT_FEATURE_VERSION pinned at 9", () => {
      expect(AGENT_FEATURE_VERSION).toBeGreaterThanOrEqual(9);
      expect(MIN_AGENT_FEATURE_VERSION).toBe(9);
    });

    it("enforces strictly read-only, zero-refresh, zero-Keychain, zero-subprocess invariants in kimi-code.ts", () => {
      const src = readFileSync("src/quota/kimi-code.ts", "utf8");
      // Must use agentFetch by default
      expect(src).toContain('import { agentFetch } from "@/cli/fetch"');
      expect(src).toContain("deps?.fetchImpl ?? agentFetch");

      // Must never write files, spawn processes, or invoke macOS Keychain security CLI
      expect(src).not.toMatch(/\b(writeFile|writeFileSync|appendFile|appendFileSync|unlink|unlinkSync|rmSync|mkdirSync)\b/);
      expect(src).not.toMatch(/node:child_process|execFile|execSync|spawnSync|\bspawn\(|\bexec\(/);
      expect(src).not.toContain("find-generic-password");
      expect(src).not.toContain("dump-keychain");

      // Must never read or send refresh_token in code (only comments may mention it)
      const codeOnly = src
        .split("\n")
        .filter((line) => !line.trim().startsWith("//"))
        .join("\n");
      expect(codeOnly).not.toContain("refresh_token");
      expect(codeOnly).not.toContain("refreshToken");
    });

    it("wires codex-chatgpt, grok-build, and cursor to default to agentFetch", async () => {
      for (const file of ["src/quota/codex-chatgpt.ts", "src/quota/grok-build.ts", "src/quota/cursor.ts"]) {
        const src = readFileSync(file, "utf8");
        expect(src).toContain('import { agentFetch } from "@/cli/fetch"');
        expect(src).toContain("deps?.fetchImpl ?? agentFetch");
      }

      // Runtime check: verify all three providers actually invoke mocked agentFetch when fetchImpl is omitted
      const root = makeTempDir();
      mkdirSync(join(root, ".codex"), { recursive: true });
      mkdirSync(join(root, ".grok"), { recursive: true });
      mkdirSync(join(root, ".cursor"), { recursive: true });
      writeFileSync(
        join(root, ".codex", "auth.json"),
        JSON.stringify({ tokens: { access_token: "codex-tok", account_id: "acct-c" } })
      );
      writeFileSync(
        join(root, ".grok", "auth.json"),
        JSON.stringify({ "https://auth.x.ai::u1": { auth_mode: "oauth", key: "grok-tok", email: "g@x.test" } })
      );
      writeFileSync(
        join(root, ".cursor", "auth.json"),
        JSON.stringify({ accessToken: "cursor-tok", email: "c@x.test" })
      );

      const originalHome = process.env.HOME;
      const originalUserProfile = process.env.USERPROFILE;
      process.env.HOME = root;
      process.env.USERPROFILE = root;
      try {
        vi.resetModules();
        const agentFetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({}), { status: 200 }));
        vi.doMock("@/cli/fetch", () => ({ agentFetch: agentFetchMock }));

        const { codexChatgptProvider } = await import("@/quota/codex-chatgpt");
        const { grokBuildProvider } = await import("@/quota/grok-build");
        const { cursorProvider } = await import("@/quota/cursor");

        await codexChatgptProvider.fetch();
        await grokBuildProvider.fetch();
        await cursorProvider.fetch();

        expect(agentFetchMock).toHaveBeenCalledTimes(3);
        expect(String(agentFetchMock.mock.calls[0]?.[0])).toContain("chatgpt.com");
        expect(String(agentFetchMock.mock.calls[1]?.[0])).toContain("grok.com");
        expect(String(agentFetchMock.mock.calls[2]?.[0])).toContain("cursor.sh");
      } finally {
        process.env.HOME = originalHome;
        process.env.USERPROFILE = originalUserProfile;
      }
    });
  });

  describe("1. F001: Kimi Code provider & Codex adversarial probes", () => {
    it("expands KIMI_CODE_HOME (~, ~/, ~\\, absolute) and ignores blank overrides", () => {
      expect(resolveKimiCodeHome("/home/alice", { KIMI_CODE_HOME: "   " })).toBe(join("/home/alice", ".kimi-code"));
      expect(resolveKimiCodeHome("/home/alice", { KIMI_CODE_HOME: "~" })).toBe("/home/alice");
      expect(resolveKimiCodeHome("/home/alice", { KIMI_CODE_HOME: "~/kimi-alt" })).toBe(join("/home/alice", "kimi-alt"));
      expect(resolveKimiCodeHome("/home/alice", { KIMI_CODE_HOME: "~\\kimi-win" })).toBe(join("/home/alice", "kimi-win"));
      expect(resolveKimiCodeHome("/home/alice", { KIMI_CODE_HOME: "/var/lib/kimi" })).toBe("/var/lib/kimi");
    });

    it("blocks oauth.key path traversal and malformed credential names, and parses TOML safely", () => {
      const root = makeTempDir();
      const kimiDir = join(root, ".kimi-code");
      mkdirSync(join(kimiDir, "credentials"), { recursive: true });
      writeFileSync(
        join(kimiDir, "config.toml"),
        [
          '[providers."managed:kimi-code"]',
          'base_url = "https://api.kimi.ai/coding/v1#keep" # trailing comment',
          '[providers."managed:kimi-code".oauth]',
          "key = 'oauth/kimi-code'",
        ].join("\n")
      );
      const parsedCfg = readKimiCodeConfig(kimiDir);
      expect(parsedCfg.baseUrl).toBe("https://api.kimi.ai/coding/v1#keep");
      expect(parsedCfg.credName).toBe("kimi-code");

      for (const badKey of [
        "oauth/../secret",
        "../../etc/passwd",
        "/etc/passwd",
        "oauth/sub/nested",
        "oauth\\win\\escape",
        "oauth/.",
        "oauth/..",
        "oauth/",
        "",
        "oauth/bad$name",
      ]) {
        writeFileSync(
          join(kimiDir, "config.toml"),
          `[providers."managed:kimi-code".oauth]\nkey = ${JSON.stringify(badKey)}\n`
        );
        expect(readKimiCodeConfig(kimiDir).credName, badKey).toBeNull();
        expect(readKimiCodeAuth({ homeDir: root, env: {} }), badKey).toBeNull();
      }
    });

    it("enforces HTTPS/loopback URL guard, strips trailing slashes, and avoids double /usages", () => {
      expect(
        resolveKimiCodeUsagesUrl({
          env: { KIMI_CODE_BASE_URL: "https://custom.kimi.example/coding/v1/usages/" },
        })
      ).toBe("https://custom.kimi.example/coding/v1/usages");
      expect(
        resolveKimiCodeUsagesUrl({ env: { KIMI_CODE_BASE_URL: "http://localhost:8080/v1" } })
      ).toBe("http://localhost:8080/v1/usages");
      expect(
        resolveKimiCodeUsagesUrl({ env: { KIMI_CODE_BASE_URL: "http://192.168.1.10/v1" } })
      ).toBeNull();
      expect(
        resolveKimiCodeUsagesUrl({ env: { KIMI_CODE_BASE_URL: "file:///etc/passwd" } })
      ).toBeNull();
      expect(resolveKimiCodeUsagesUrl({ env: {}, configBaseUrl: null, region: null })).toBe(
        "https://api.kimi.ai/coding/v1/usages"
      );
      expect(resolveKimiCodeUsagesUrl({ env: {}, configBaseUrl: null, region: "cn" })).toBe(
        "https://api.kimi.com/coding/v1/usages"
      );
    });

    it("falls back from PII user_id to non-PII sub or sha256 prefix, and leaves ~/.kimi-code untouched on disk", () => {
      const root = makeTempDir();
      const kimiDir = join(root, ".kimi-code");
      const credDir = join(kimiDir, "credentials");
      mkdirSync(credDir, { recursive: true });

      const subOnlyToken = makeJwt({ user_id: "alice@example.com", sub: "kimi_sub_99", exp: 1_900_000_000 });
      const credFile = join(credDir, "kimi-code.json");
      writeFileSync(
        credFile,
        JSON.stringify({ access_token: subOnlyToken, refresh_token: "rt-secret", expires_at: 1_900_000_000 })
      );
      const beforeMtime = statSync(credFile).mtimeMs;
      const beforeFiles = readdirSync(credDir);

      const auth1 = readKimiCodeAuth({ homeDir: root, env: {} });
      expect(auth1?.accountKey).toBe("kimi_sub_99");
      expect(auth1?.expiresAtMs).toBe(1_900_000_000_000);
      expect(statSync(credFile).mtimeMs).toBe(beforeMtime);
      expect(readdirSync(credDir)).toEqual(beforeFiles);

      // Control characters or >128 chars in sub also rejected -> sha256 fallback
      const badToken = makeJwt({ user_id: "u\u0007id", sub: "x".repeat(129) });
      writeFileSync(credFile, JSON.stringify({ access_token: badToken, expires_at: "2099-01-01T00:00:00Z" }));
      const auth2 = readKimiCodeAuth({ homeDir: root, env: {} });
      expect(auth2?.accountKey).toMatch(/^kimi-[0-9a-f]{12}$/);
      expect(auth2?.expiresAtMs).toBe(Date.parse("2099-01-01T00:00:00Z"));
    });

    it("silently skips expired tokens (including exact expiresAtMs === nowMs boundary) without polluting runConfiguredProviders errors", async () => {
      const root = makeTempDir();
      const kimiDir = join(root, ".kimi-code");
      mkdirSync(join(kimiDir, "credentials"), { recursive: true });
      const expSec = 1_800_000_000;
      const token = makeJwt({ user_id: "kimi-boundary", exp: expSec });
      writeFileSync(
        join(kimiDir, "credentials", "kimi-code.json"),
        JSON.stringify({ access_token: token, refresh_token: "never-call", expires_at: expSec })
      );

      const fetchMock = vi.fn();
      const expiredAtBoundary = createKimiCodeProvider({
        homeDir: root,
        env: {},
        fetchImpl: fetchMock as unknown as typeof fetch,
        nowMs: () => expSec * 1000,
      });

      const agg = await runConfiguredProviders([expiredAtBoundary]);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(agg.snapshots).toEqual([]);
      expect(agg.errors).toEqual({});
    });

    it("ignores out-of-range used_ratio and invalid boosterWallet shapes in mapKimiUsagesToSnapshots", () => {
      const snapshots = mapKimiUsagesToSnapshots(
        {
          usages: {
            limit_5h: { used_ratio: -0.01 },
            limit_7d: { used_ratio: 1.01 },
            limit_month_total: { used_ratio: 0 },
            limit_month_code: { used_ratio: 1, reset_time: "not-a-date" },
          },
          boosterWallet: {
            balance: { type: "OTHER", amount: 100_000_000, amountLeft: 50_000_000 },
          },
        },
        "acct-edge"
      );

      expect(snapshots.map((s) => s.windowKey)).toEqual(["limit_month_total", "limit_month_code"]);
      expect(snapshots[0].utilization).toBe(0);
      expect(snapshots[1].utilization).toBe(1);
      expect(snapshots[1].resetsAt).toBeUndefined();
    });

    it("codexChatgptProvider preserves tokens.account_id across {}, HTTP error, and network throw with redaction & 300-char cap", async () => {
      const root = makeTempDir();
      mkdirSync(join(root, ".codex"), { recursive: true });
      const secret = "sk-codex-eval-secret-9999";
      writeFileSync(
        join(root, ".codex", "auth.json"),
        JSON.stringify({ tokens: { access_token: secret, account_id: "acct-tokens-only" } })
      );

      const originalHome = process.env.HOME;
      const originalUserProfile = process.env.USERPROFILE;
      process.env.HOME = root;
      process.env.USERPROFILE = root;
      try {
        vi.resetModules();
        const { createCodexChatgptProvider } = await import("@/quota/codex-chatgpt");

        const pEmpty = createCodexChatgptProvider({
          fetchImpl: (async () => new Response(JSON.stringify({}), { status: 200 })) as unknown as typeof fetch,
        });
        const rEmpty = await pEmpty.fetch();
        expect(rEmpty.error?.code).toBe("invalid_payload");
        expect(rEmpty.accountKey).toBe("acct-tokens-only");
        expect(rEmpty.snapshots).toEqual([]);

        const pHttp = createCodexChatgptProvider({
          fetchImpl: (async () =>
            new Response(`${"A".repeat(250)} token=${secret} ${"B".repeat(150)}`, { status: 502 })) as unknown as typeof fetch,
        });
        const rHttp = await pHttp.fetch();
        expect(rHttp.error?.code).toBe(502);
        expect(rHttp.accountKey).toBe("acct-tokens-only");
        expect(rHttp.error?.message.length).toBeLessThanOrEqual(300);
        expect(rHttp.error?.message).not.toContain(secret);
      } finally {
        process.env.HOME = originalHome;
        process.env.USERPROFILE = originalUserProfile;
      }
    });
  });

  describe("2. F002: Quota batch validation & route boundaries (F-38)", () => {
    it("accepts exact upper bounds (100 snapshots, 16384-byte rawJson, MAX_SAFE_INTEGER) and rejects +1 overflow", () => {
      const maxRaw = { pad: "a".repeat(MAX_QUOTA_RAW_JSON_BYTES - '{"pad":""}'.length) };
      expect(Buffer.byteLength(JSON.stringify(maxRaw), "utf8")).toBe(MAX_QUOTA_RAW_JSON_BYTES);

      const atLimit = parseQuotaSnapshotBatchBody({
        device: { id: "d".repeat(128) },
        snapshots: Array.from({ length: MAX_QUOTA_BATCH_SNAPSHOTS }, (_, idx) => ({
          provider: "p".repeat(64),
          accountKey: "a".repeat(128),
          windowKey: `${idx}-${"w".repeat(120)}`.slice(0, 128),
          utilization: idx % 2 === 0 ? 0 : 1,
          usedRaw: Number.MAX_SAFE_INTEGER,
          limitRaw: Number.MAX_SAFE_INTEGER,
          unit: "u".repeat(32),
          resetsAt: "2026-12-31T23:59:59.000Z",
          rawJson: idx === 0 ? maxRaw : undefined,
        })),
      });
      expect(atLimit.error).toBeUndefined();
      expect(atLimit.snapshots).toHaveLength(MAX_QUOTA_BATCH_SNAPSHOTS);

      const overBytes = { pad: "a".repeat(MAX_QUOTA_RAW_JSON_BYTES - '{"pad":""}'.length + 1) };
      expect(
        parseQuotaSnapshotBatchBody({
          snapshots: [{ provider: "kimi-code", accountKey: "a", windowKey: "w", rawJson: overBytes }],
        }).error
      ).toContain(`${MAX_QUOTA_RAW_JSON_BYTES}`);

      expect(
        parseQuotaSnapshotBatchBody({
          device: { id: "bad\u0000id" },
          snapshots: [],
        }).error
      ).toContain("control");

      expect(
        parseQuotaSnapshotBatchBody({
          snapshots: [{ provider: "kimi-code", accountKey: "a", windowKey: "w", utilization: Number.NaN }],
        }).error
      ).toContain("between 0 and 1");
    });

    it("route returns 400 before DB write on invalid payload while preserving 401/403/200/cache contracts", async () => {
      vi.resetModules();
      const authMock = vi.fn(async () => ({ userId: "u-eval", deviceId: "dev-eval" }));
      const createManyMock = vi.fn(async () => ({ count: 1 }));
      const invalidateMock = vi.fn();

      vi.doMock("@/server/auth", () => ({
        authenticateDeviceToken: authMock,
        unauthorized: () => Response.json({ error: "unauthorized" }, { status: 401 }),
        forbidden: (m: string) => Response.json({ error: m }, { status: 403 }),
      }));
      vi.doMock("@/server/db", () => ({
        prisma: { quotaSnapshot: { createMany: createManyMock } },
      }));
      vi.doMock("@/server/fresh-cache", () => ({
        invalidateUserQuotaCache: invalidateMock,
      }));

      const { POST } = await import("../../app/api/quota/snapshots/batch/route");

      const makeReq = (body: unknown) =>
        new NextRequest("http://localhost/api/quota/snapshots/batch", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: typeof body === "string" ? body : JSON.stringify(body),
        });

      const r400 = await POST(
        makeReq({ snapshots: [{ provider: "kimi-code", accountKey: "a", windowKey: "w", resetsAt: "bogus" }] })
      );
      expect(r400.status).toBe(400);
      expect(createManyMock).not.toHaveBeenCalled();
      expect(invalidateMock).not.toHaveBeenCalled();

      const r403 = await POST(makeReq({ device: { id: "wrong-dev" }, snapshots: [] }));
      expect(r403.status).toBe(403);
      expect(createManyMock).not.toHaveBeenCalled();

      const r200 = await POST(
        makeReq({
          device: { id: "dev-eval" },
          snapshots: [{ provider: "kimi-code", accountKey: "k-1", windowKey: "limit_5h", utilization: 0.2 }],
        })
      );
      expect(r200.status).toBe(200);
      expect(createManyMock).toHaveBeenCalledTimes(1);
      expect(invalidateMock).toHaveBeenCalledWith("u-eval");
    });
  });

  describe("3. F003: Presentation & Subscription Equivalent wiring for kimi-code", () => {
    it("excludes booster_wallet from summarizeProviderQuota bottleneck calculation", () => {
      const now = Date.parse("2026-12-08T10:10:00.000Z");
      const freshAt = "2026-12-08T10:09:00.000Z";
      const summary = summarizeProviderQuota(
        "kimi-code",
        [
          {
            accountKey: "k-1",
            capturedAt: freshAt,
            capturedBy: null,
            windows: [
              { windowKey: "limit_5h", utilization: 0.2, usedRaw: null, limitRaw: null, unit: "percent", resetsAt: null, capturedAt: freshAt, rawJson: null },
              { windowKey: "booster_wallet", utilization: 0.99, usedRaw: 99, limitRaw: 100, unit: "cents", resetsAt: null, capturedAt: freshAt, rawJson: null },
            ],
          },
        ],
        now
      );
      expect(summary).toEqual({
        provider: "kimi-code",
        remaining: 80,
        tone: "healthy",
        accountCount: 1,
      });
    });

    it("falls back along limit_month_code > limit_month_total > limit_7d > limit_5h when higher-priority windows lack sufficient sample", () => {
      const spec = EQUIVALENT_PROVIDER_SPECS["kimi-code"];
      expect(EQUIVALENT_PROVIDER_ORDER).toContain("kimi-code");
      expect(spec.source).toBe("kimicode");

      const nowMs = Date.parse("2026-12-08T10:00:00.000Z");
      const lookbackStartMs = nowMs - 30 * 86_400_000;
      const pointsByWindow = new Map<string, QuotaHistoryPoint[]>([
        [
          "limit_month_code",
          [
            {
              provider: "kimi-code",
              accountKey: "k-1",
              windowKey: "limit_month_code",
              utilization: 0.1,
              resetsAt: "2027-01-01T00:00:00.000Z",
              capturedAt: "2026-12-07T00:00:00.000Z",
              capturedBy: "d1",
              rawJson: { limit_window_seconds: 2_592_000 },
            },
            {
              provider: "kimi-code",
              accountKey: "k-1",
              windowKey: "limit_month_code",
              utilization: 0.12, // delta 0.02 < MIN_EFFECTIVE_WINDOW_UNITS (0.05)
              resetsAt: "2027-01-01T00:00:00.000Z",
              capturedAt: "2026-12-08T00:00:00.000Z",
              capturedBy: "d1",
              rawJson: { limit_window_seconds: 2_592_000 },
            },
          ],
        ],
        [
          "limit_7d",
          [
            {
              provider: "kimi-code",
              accountKey: "k-1",
              windowKey: "limit_7d",
              utilization: 0,
              resetsAt: "2026-12-14T00:00:00.000Z",
              capturedAt: "2026-12-07T00:00:00.000Z",
              capturedBy: "d1",
              rawJson: { limit_window_seconds: 604_800 },
            },
            {
              provider: "kimi-code",
              accountKey: "k-1",
              windowKey: "limit_7d",
              utilization: 0.2,
              resetsAt: "2026-12-14T00:00:00.000Z",
              capturedAt: "2026-12-08T00:00:00.000Z",
              capturedBy: "d1",
              rawJson: { limit_window_seconds: 604_800 },
            },
          ],
        ],
      ]);

      const chosen = selectPoolCandidateIntervals({
        provider: "kimi-code",
        poolKey: "default",
        accountKey: "k-1",
        pointsByWindow,
        candidateWindowOrder: [...spec.preferredWindowOrder!],
        lookbackStartMs,
        planCutoffMs: null,
        nowMs,
      });
      expect(chosen.windowKey).toBe("limit_7d");
      expect(chosen.intervals[0].source).toBe("kimicode");
    });

    it("computeSubscriptionEquivalentMonthly SQL Query 1 includes kimi-code 4 windows and excludes booster_wallet", async () => {
      vi.resetModules();
      const queryRawMock = vi.fn(async (sql: unknown) => {
        const text = Array.isArray((sql as { strings?: string[] })?.strings)
          ? (sql as { strings: string[] }).strings.join(" ")
          : "";
        if (text.includes("WITH windowed AS")) {
          expect(text).toContain("'kimi-code'");
          expect(text).toContain("'limit_month_code'");
          expect(text).toContain("'limit_month_total'");
          expect(text).toContain("'limit_7d'");
          expect(text).toContain("'limit_5h'");
          expect(text).not.toContain("'booster_wallet'");
          return [];
        }
        return [];
      });
      vi.doMock("@/server/db", () => ({ prisma: { $queryRaw: queryRawMock } }));
      vi.doMock("@/server/model-prices", () => ({ getEffectivePrices: vi.fn(async () => ({})) }));

      const { computeSubscriptionEquivalentMonthly } = await import("@/server/subscription-equivalent");
      const summary = await computeSubscriptionEquivalentMonthly("user-sql-probe", Date.parse("2026-12-08T10:00:00.000Z"));
      expect(queryRawMock).toHaveBeenCalledTimes(1);
      expect(summary.totals.activeProviderCount).toBe(0);
    });
  });

  describe("4. F004 & End-to-End Integration: Provider -> Batch -> Presentation -> Equiv -> SubscriptionCard SSR", () => {
    it("keeps en & zh-CN subscription keys/placeholders symmetric and empty-state multi-tool generic", () => {
      const en = JSON.parse(readFileSync("messages/en.json", "utf8")) as { subscription: Record<string, unknown> };
      const zh = JSON.parse(readFileSync("messages/zh-CN.json", "utf8")) as { subscription: Record<string, unknown> };

      const enFlat = flattenKeys(en.subscription);
      const zhFlat = flattenKeys(zh.subscription);
      expect(Object.keys(enFlat)).toEqual(Object.keys(zhFlat));
      for (const key of Object.keys(enFlat)) {
        expect(extractPlaceholders(zhFlat[key]), key).toEqual(extractPlaceholders(enFlat[key]));
      }

      expect(enFlat["summary.providers.kimi-code"]).toBe("Kimi");
      expect(zhFlat["summary.providers.kimi-code"]).toBe("Kimi");
      expect(enFlat["empty.title"]).not.toContain("Codex CLI");
      expect(enFlat["empty.hint"]).toContain("Kimi");
      expect(zhFlat["empty.hint"]).toContain("Kimi");
    });

    it("executes full end-to-end Kimi pipeline from active /usages fetch to SubscriptionCard SSR in en & zh-CN", async () => {
      const root = makeTempDir();
      const kimiDir = join(root, ".kimi-code");
      mkdirSync(join(kimiDir, "credentials"), { recursive: true });
      writeFileSync(join(kimiDir, "region"), "cn");
      const nowMs = Date.parse("2026-12-08T10:05:00.000Z");
      const expSec = Math.floor((nowMs + 600_000) / 1000);
      const token = makeJwt({ user_id: "kimi_e2e_acct", exp: expSec });
      writeFileSync(
        join(kimiDir, "credentials", "kimi-code.json"),
        JSON.stringify({ access_token: token, expires_at: expSec })
      );

      const provider = createKimiCodeProvider({
        homeDir: root,
        env: {},
        nowMs: () => nowMs,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              usages: {
                limit_5h: { used_ratio: 0.1, reset_time: "2026-12-08T14:00:00Z" },
                limit_7d: { used_ratio: 0.25, reset_time: "2026-12-14T00:00:00Z" },
                limit_month_total: { used_ratio: 0.4 },
                limit_month_code: { used_ratio: 0.5, reset_time: "2027-01-01T00:00:00Z" },
              },
              boosterWallet: {
                balance: { type: "BOOSTER", amount: 500_000_000, amountLeft: 325_000_000 },
                monthlyChargeLimitEnabled: false,
                monthlyChargeLimit: { priceInCents: 2000, currency: "USD" },
                monthlyUsed: { priceInCents: 175, currency: "USD" },
              },
            }),
            { status: 200 }
          )) as unknown as typeof fetch,
      });

      // Step 1: Provider -> runConfiguredProviders
      const collected = await runConfiguredProviders([provider]);
      expect(collected.errors).toEqual({});
      expect(collected.snapshots).toHaveLength(5);

      // Step 2: Validate via parseQuotaSnapshotBatchBody
      const batchParsed = parseQuotaSnapshotBatchBody({
        device: { id: "dev-e2e" },
        snapshots: collected.snapshots,
      });
      expect(batchParsed.error).toBeUndefined();
      expect(batchParsed.snapshots).toHaveLength(5);

      // Step 3: Build QuotaLatestProvider & summarizeProviderQuota
      const capturedAtIso = new Date(nowMs - 60_000).toISOString();
      const latestKimi: QuotaLatestProvider = {
        accountKey: "kimi_e2e_acct",
        capturedAt: capturedAtIso,
        capturedBy: { id: "dev-e2e", name: "MacBook-Pro" },
        windows: batchParsed.snapshots.map((s) => ({
          windowKey: s.windowKey,
          capturedAt: capturedAtIso,
          utilization: s.utilization ?? null,
          usedRaw: s.usedRaw ?? null,
          limitRaw: s.limitRaw ?? null,
          unit: s.unit ?? null,
          resetsAt: s.resetsAt ? s.resetsAt.toISOString() : null,
          rawJson: s.rawJson ?? null,
        })),
      };

      const summary = summarizeProviderQuota("kimi-code", [latestKimi], nowMs);
      expect(summary).toEqual({
        provider: "kimi-code",
        remaining: 50,
        tone: "healthy",
        accountCount: 1,
      });

      // Step 4: Equivalent monthly estimate over limit_month_code
      const monthCodeSnap = latestKimi.windows.find((w) => w.windowKey === "limit_month_code")!;
      const historyPoints: QuotaHistoryPoint[] = [
        {
          provider: "kimi-code",
          accountKey: "kimi_e2e_acct",
          windowKey: "limit_month_code",
          utilization: 0,
          resetsAt: monthCodeSnap.resetsAt,
          capturedAt: "2026-12-02T00:00:00.000Z",
          capturedBy: "dev-e2e",
          rawJson: monthCodeSnap.rawJson,
        },
        {
          provider: "kimi-code",
          accountKey: "kimi_e2e_acct",
          windowKey: "limit_month_code",
          utilization: monthCodeSnap.utilization,
          resetsAt: monthCodeSnap.resetsAt,
          capturedAt: capturedAtIso,
          capturedBy: "dev-e2e",
          rawJson: monthCodeSnap.rawJson,
        },
      ];
      const spec = EQUIVALENT_PROVIDER_SPECS["kimi-code"];
      const candidate = selectPoolCandidateIntervals({
        provider: "kimi-code",
        poolKey: "default",
        accountKey: "kimi_e2e_acct",
        pointsByWindow: new Map([["limit_month_code", historyPoints]]),
        candidateWindowOrder: [...spec.preferredWindowOrder!],
        lookbackStartMs: nowMs - 30 * 86_400_000,
        planCutoffMs: null,
        nowMs,
      });
      const poolEst = computePoolEquivalentEstimate({
        candidate,
        usageByIntervalId: new Map([
          [candidate.intervals[0].intervalId, { costUsd: 60, unpricedTokens: 0, totalTokens: 500_000, unattributedTokens: 0 }],
        ]),
        multiAccountCaveat: false,
      });
      expect(poolEst.status).toBe("ok");
      expect(poolEst.equivalentMonthlyUsd).toBeCloseTo(120);

      // Step 5: Render SubscriptionCard in both locales
      vi.resetModules();
      vi.useFakeTimers();
      vi.setSystemTime(new Date(nowMs));
      const getQuotaLatestMock = vi.fn(async () => ({
        byProvider: { "kimi-code": latestKimi },
        accountsByProvider: { "kimi-code": [latestKimi] },
      }));
      const getTimezoneMock = vi.fn(async () => "Asia/Shanghai");
      const getLocaleMock = vi.fn();
      const getTranslationsMock = vi.fn();

      vi.doMock("@/server/quota", () => ({ getQuotaLatest: getQuotaLatestMock }));
      vi.doMock("@/server/timezone", () => ({ getUserTimezone: getTimezoneMock }));
      vi.doMock("next-intl/server", () => ({
        getLocale: getLocaleMock,
        getTranslations: getTranslationsMock,
      }));
      (globalThis as Record<string, unknown>).React = React;

      const { SubscriptionCard } = await import("../../app/_components/subscription-card");

      for (const locale of ["en", "zh-CN"] as const) {
        const messages = JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"));
        getLocaleMock.mockResolvedValue(locale);
        getTranslationsMock.mockResolvedValue(
          createTranslator({ locale, messages, onError: (err) => { throw err; } })
        );

        const html = renderToStaticMarkup(
          await SubscriptionCard({
            userId: "u-e2e",
            equivalentMonthly: {
              computedAt: new Date(nowMs).toISOString(),
              lookbackDays: 30,
              byProvider: {
                "kimi-code": {
                  provider: "kimi-code",
                  accountKey: "kimi_e2e_acct",
                  source: "kimicode",
                  status: "ok",
                  equivalentMonthlyUsd: poolEst.equivalentMonthlyUsd,
                  observedCostUsd: poolEst.observedCostUsd,
                  observedMonthShare: poolEst.observedMonthShare,
                  observedWindowUnits: poolEst.observedWindowUnits,
                  cycleCount: poolEst.cycleCount,
                  windowKey: poolEst.windowKey,
                  windowSeconds: poolEst.windowSeconds,
                  unpricedTokens: 0,
                  totalTokens: 500_000,
                  unattributedTokens: 0,
                  confidence: poolEst.confidence,
                  pools: [poolEst],
                  partialPools: false,
                  multiAccountCaveat: false,
                  deviceScoped: false,
                  planChangedWithinLookback: false,
                  currentPlanLabel: null,
                  usedShortWindowFallback: false,
                  grokProductBasis: null,
                },
              },
              totals: {
                totalEquivalentMonthlyUsd: 120,
                includedProviderCount: 1,
                activeProviderCount: 1,
                hasPartialEstimate: false,
              },
            },
          })
        );

        expect(html).toContain('data-summary-provider="kimi-code" data-summary-tone="healthy"');
        expect(html).toContain('data-summary-provider-equivalent="kimi-code"');
        expect(html).toContain('data-provider="kimi-code"');
        expect(html).toContain('data-equivalent-provider="kimi-code" data-equivalent-status="ok"');
        expect(html).toContain("$3.25");
        expect(html).toContain("$5.00");
        expect(html).toContain("$120");
        expect(html).not.toContain("lg:grid-cols-2");
        expect(html).not.toContain("monthly cap used");
        expect(html).not.toContain("本月加量限额已用");
        expect(html).not.toContain("subscription.");
      }
    });
  });
});
