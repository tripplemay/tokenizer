import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createKimiCodeProvider,
  mapKimiUsagesToSnapshots,
  readKimiCodeAuth,
  readKimiCodeConfig,
  resolveKimiCodeHome,
  resolveKimiCodeUsagesUrl,
} from "@/quota/kimi-code";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tokenizer-kimi-quota-"));
  tempDirs.push(dir);
  return dir;
}

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig-test`;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Kimi Code path, config, and URL resolution", () => {
  it("resolves KIMI_CODE_HOME with ~ expansion or falls back to ~/.kimi-code", () => {
    expect(resolveKimiCodeHome("/home/u", {})).toBe(join("/home/u", ".kimi-code"));
    expect(resolveKimiCodeHome("/home/u", { KIMI_CODE_HOME: "~/custom-kimi" })).toBe(join("/home/u", "custom-kimi"));
    expect(resolveKimiCodeHome("/home/u", { KIMI_CODE_HOME: "~" })).toBe("/home/u");
    expect(resolveKimiCodeHome("/home/u", { KIMI_CODE_HOME: "/opt/kimi-state" })).toBe("/opt/kimi-state");
  });

  it("parses config.toml base_url and oauth.key and guards against oauth.key path traversal", () => {
    const root = makeTempDir();
    const kimiDir = join(root, ".kimi-code");
    mkdirSync(join(kimiDir, "credentials"), { recursive: true });
    writeFileSync(join(kimiDir, "region"), "cn\n");
    writeFileSync(
      join(kimiDir, "config.toml"),
      [
        '[providers."managed:kimi-code"]',
        'type = "kimi"',
        'base_url = "https://api.kimi.com/coding/v1" # cn endpoint',
        "",
        '[providers."managed:kimi-code".oauth]',
        'storage = "file"',
        'key = "oauth/kimi-work"',
      ].join("\n")
    );
    const token = makeJwt({ user_id: "usr_alnum_01", exp: 2_000_000_000 });
    writeFileSync(
      join(kimiDir, "credentials", "kimi-work.json"),
      JSON.stringify({ access_token: token, refresh_token: "never-touch", expires_at: 2_000_000_000 })
    );

    const cfg = readKimiCodeConfig(kimiDir);
    expect(cfg).toEqual({
      baseUrl: "https://api.kimi.com/coding/v1",
      credName: "kimi-work",
      region: "cn",
    });

    const auth = readKimiCodeAuth({ homeDir: root, env: {} });
    expect(auth).not.toBeNull();
    expect(auth?.accountKey).toBe("usr_alnum_01");
    expect(auth?.usagesUrl).toBe("https://api.kimi.com/coding/v1/usages");
    expect(auth?.expiresAtMs).toBe(2_000_000_000 * 1000);

    // Reject path traversal inside oauth.key
    writeFileSync(
      join(kimiDir, "config.toml"),
      [
        '[providers."managed:kimi-code".oauth]',
        'key = "oauth/../../etc/passwd"',
      ].join("\n")
    );
    expect(readKimiCodeConfig(kimiDir).credName).toBeNull();
    expect(readKimiCodeAuth({ homeDir: root, env: {} })).toBeNull();
  });

  it("resolves usages URL in precedence KIMI_CODE_BASE_URL > config.toml > region (cn vs global)", () => {
    expect(resolveKimiCodeUsagesUrl({ env: {}, configBaseUrl: null, region: "cn" })).toBe(
      "https://api.kimi.com/coding/v1/usages"
    );
    expect(resolveKimiCodeUsagesUrl({ env: {}, configBaseUrl: null, region: "global" })).toBe(
      "https://api.kimi.ai/coding/v1/usages"
    );
    expect(
      resolveKimiCodeUsagesUrl({
        env: { KIMI_CODE_BASE_URL: "https://proxy.example.com/coding/v1/" },
        configBaseUrl: "https://api.kimi.com/coding/v1",
        region: "cn",
      })
    ).toBe("https://proxy.example.com/coding/v1/usages");
    expect(
      resolveKimiCodeUsagesUrl({
        env: { KIMI_CODE_BASE_URL: "http://evil.example.com/v1" },
      })
    ).toBeNull();
    expect(
      resolveKimiCodeUsagesUrl({
        env: { KIMI_CODE_BASE_URL: "http://127.0.0.1:4100/v1" },
      })
    ).toBe("http://127.0.0.1:4100/v1/usages");
  });

  it("rejects email-like PII from accountKey and falls back to non-PII sha256 prefix", () => {
    const root = makeTempDir();
    const kimiDir = join(root, ".kimi-code");
    mkdirSync(join(kimiDir, "credentials"), { recursive: true });
    const emailJwt = makeJwt({ user_id: "user@example.com", sub: "user@example.com" });
    writeFileSync(join(kimiDir, "credentials", "kimi-code.json"), JSON.stringify({ access_token: emailJwt }));

    const auth = readKimiCodeAuth({ homeDir: root, env: {} });
    expect(auth).not.toBeNull();
    expect(auth?.accountKey).toMatch(/^kimi-[0-9a-f]{12}$/);
    expect(auth?.accountKey).not.toContain("@");
  });
});

describe("mapKimiUsagesToSnapshots & createKimiCodeProvider", () => {
  it("skips HTTP fetch silently without error when access_token is expired (zero refresh)", async () => {
    const root = makeTempDir();
    const kimiDir = join(root, ".kimi-code");
    mkdirSync(join(kimiDir, "credentials"), { recursive: true });
    const token = makeJwt({ user_id: "acct-kimi-1", exp: 1_700_000_000 });
    writeFileSync(
      join(kimiDir, "credentials", "kimi-code.json"),
      JSON.stringify({ access_token: token, refresh_token: "rt-do-not-use", expires_at: 1_700_000_000 })
    );

    const fetchMock = vi.fn();
    const provider = createKimiCodeProvider({
      homeDir: root,
      env: {},
      fetchImpl: fetchMock as unknown as typeof fetch,
      nowMs: () => 1_700_000_000 * 1000 + 1_000,
    });

    expect(await provider.isConfigured()).toBe(true);
    const res = await provider.fetch();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res).toEqual({ snapshots: [], accountKey: "acct-kimi-1" });
    expect(res.error).toBeUndefined();
  });

  it("maps 4 rate windows and boosterWallet on active session GET /usages", async () => {
    const root = makeTempDir();
    const kimiDir = join(root, ".kimi-code");
    mkdirSync(join(kimiDir, "credentials"), { recursive: true });
    writeFileSync(join(kimiDir, "region"), "cn");
    const futureExpSec = 1_900_000_000;
    const token = makeJwt({ sub: "kimi-user-42", exp: futureExpSec });
    writeFileSync(
      join(kimiDir, "credentials", "kimi-code.json"),
      JSON.stringify({ access_token: token, expires_at: futureExpSec })
    );

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.kimi.com/coding/v1/usages");
      expect((init?.headers as Record<string, string>)?.authorization).toBe(`Bearer ${token}`);
      return new Response(
        JSON.stringify({
          usages: {
            limit_5h: { used_ratio: 0.12, reset_time: "2026-12-08T18:00:00Z" },
            limit_7d: { used_ratio: 0.34, reset_time: "2026-12-14T00:00:00Z" },
            limit_month_total: { used_ratio: 0.45 },
            limit_month_code: { used_ratio: 0.56, reset_time: "2027-01-01T00:00:00Z" },
          },
          boosterWallet: {
            balance: { type: "BOOSTER", amount: 500_000_000, amountLeft: 325_000_000 },
            monthlyChargeLimitEnabled: false,
            monthlyChargeLimit: { priceInCents: 2000, currency: "USD" },
            monthlyUsed: { priceInCents: 175, currency: "USD" },
          },
        }),
        { status: 200 }
      );
    });

    const provider = createKimiCodeProvider({
      homeDir: root,
      env: {},
      fetchImpl: fetchMock as unknown as typeof fetch,
      nowMs: () => (futureExpSec - 300) * 1000,
    });

    const res = await provider.fetch();
    expect(res.error).toBeUndefined();
    expect(res.accountKey).toBe("kimi-user-42");
    expect(res.snapshots).toHaveLength(5);

    const codeMonth = res.snapshots.find((s) => s.windowKey === "limit_month_code");
    expect(codeMonth).toMatchObject({
      provider: "kimi-code",
      accountKey: "kimi-user-42",
      utilization: 0.56,
      unit: "percent",
      resetsAt: "2027-01-01T00:00:00.000Z",
      rawJson: { limit_window_seconds: 2_592_000, used_ratio: 0.56, reset_time: "2027-01-01T00:00:00.000Z" },
    });

    const limit5h = res.snapshots.find((s) => s.windowKey === "limit_5h");
    expect(limit5h?.rawJson).toMatchObject({ limit_window_seconds: 18_000 });
    const limit7d = res.snapshots.find((s) => s.windowKey === "limit_7d");
    expect(limit7d?.rawJson).toMatchObject({ limit_window_seconds: 604_800 });

    const booster = res.snapshots.find((s) => s.windowKey === "booster_wallet");
    expect(booster).toMatchObject({
      windowKey: "booster_wallet",
      usedRaw: 175,
      limitRaw: 500,
      unit: "cents",
      rawJson: { balanceCents: 325, totalCents: 500, currency: "USD", monthlyChargeLimitEnabled: false },
    });
    expect(booster?.utilization).toBeCloseTo(0.35);

    // Monthly charge limit enabled uses monthlyUsed / monthlyChargeLimit
    const capped = mapKimiUsagesToSnapshots(
      {
        boosterWallet: {
          balance: { type: "BOOSTER", amount: 500_000_000, amountLeft: 300_000_000 },
          monthlyChargeLimitEnabled: true,
          monthlyChargeLimit: { priceInCents: 1000, currency: "CNY" },
          monthlyUsed: { priceInCents: 250, currency: "CNY" },
        },
      },
      "kimi-user-42"
    );
    expect(capped[0]).toMatchObject({
      windowKey: "booster_wallet",
      utilization: 0.25,
      usedRaw: 250,
      limitRaw: 1000,
      rawJson: { currency: "CNY", monthlyChargeLimitEnabled: true },
    });
  });

  it("handles empty payload, HTTP errors, and fetch throws with strict token redaction", async () => {
    const root = makeTempDir();
    const kimiDir = join(root, ".kimi-code");
    mkdirSync(join(kimiDir, "credentials"), { recursive: true });
    const secret = makeJwt({ user_id: "acct-redact", exp: 1_900_000_000 });
    writeFileSync(
      join(kimiDir, "credentials", "kimi-code.json"),
      JSON.stringify({ access_token: secret, expires_at: 1_900_000_000 })
    );

    const pEmpty = createKimiCodeProvider({
      homeDir: root,
      env: {},
      nowMs: () => 1_800_000_000 * 1000,
      fetchImpl: (async () => new Response(JSON.stringify({}), { status: 200 })) as unknown as typeof fetch,
    });
    const emptyRes = await pEmpty.fetch();
    expect(emptyRes.error?.code).toBe("invalid_payload");

    const p401 = createKimiCodeProvider({
      homeDir: root,
      env: {},
      nowMs: () => 1_800_000_000 * 1000,
      fetchImpl: (async () =>
        new Response(`${"E".repeat(280)} bearer ${secret}`, { status: 401 })) as unknown as typeof fetch,
    });
    const httpErr = await p401.fetch();
    expect(httpErr.error?.code).toBe(401);
    expect(httpErr.error?.message).not.toContain(secret.slice(0, 20));
    expect(httpErr.error?.message.length).toBeLessThanOrEqual(300);

    const pThrow = createKimiCodeProvider({
      homeDir: root,
      env: {},
      nowMs: () => 1_800_000_000 * 1000,
      fetchImpl: (async () => {
        throw new Error(`network failure for ${secret}`);
      }) as unknown as typeof fetch,
    });
    const netErr = await pThrow.fetch();
    expect(netErr.error?.code).toBe("fetch_error");
    expect(netErr.error?.message).not.toContain(secret);
    expect(netErr.error?.message).toContain("[REDACTED]");
  });
});
