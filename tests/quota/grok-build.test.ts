import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createGrokBuildProvider,
  mapGrokBillingToSnapshots,
  readGrokAuthFile,
} from "@/quota/grok-build";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tokenizer-grok-quota-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("readGrokAuthFile", () => {
  it("extracts OAuth token under dynamic auth.x.ai key and ignores standalone api_key", () => {
    const root = makeTempDir();
    mkdirSync(join(root, ".grok"), { recursive: true });
    writeFileSync(
      join(root, ".grok", "auth.json"),
      JSON.stringify({
        "xai::api_key": { key: "xai-api-only-key", auth_mode: "api_key" },
        "https://auth.x.ai::user-uuid-1": {
          key: "jwt-oauth-token-123",
          auth_mode: "oauth",
          email: "grok@example.com",
          user_id: "uid-1",
          expires_at: "2027-01-01T00:00:00Z",
        },
      })
    );

    const auth = readGrokAuthFile(root);
    expect(auth).toEqual({
      accessToken: "jwt-oauth-token-123",
      accountKey: "grok@example.com",
      expiresAt: "2027-01-01T00:00:00Z",
    });
  });

  it("returns null when only api_key entries or missing files exist", async () => {
    const root = makeTempDir();
    expect(readGrokAuthFile(root)).toBeNull();

    mkdirSync(join(root, ".grok"), { recursive: true });
    writeFileSync(
      join(root, ".grok", "auth.json"),
      JSON.stringify({
        "xai::api_key": { key: "xai-only-secret", auth_mode: "api_key" },
      })
    );

    expect(readGrokAuthFile(root)).toBeNull();
    const provider = createGrokBuildProvider({ homeDir: root });
    expect(await provider.isConfigured()).toBe(false);
  });

  it("respects GROK_HOME env override", () => {
    const root = makeTempDir();
    const custom = join(root, "custom-grok-home");
    mkdirSync(custom, { recursive: true });
    writeFileSync(
      join(custom, "auth.json"),
      JSON.stringify({ auth_mode: "oauth", key: "jwt-flat", user_id: "u-flat" })
    );

    const auth = readGrokAuthFile(root, { GROK_HOME: custom });
    expect(auth).toEqual({ accessToken: "jwt-flat", accountKey: "u-flat" });
  });
});

describe("mapGrokBillingToSnapshots", () => {
  it("maps creditUsagePercent, billingPeriodEnd, products, tier, and optional on_demand cap", () => {
    const rows = mapGrokBillingToSnapshots(
      {
        subscription_tier: "supergrok",
        config: {
          monthlyLimit: { val: 150000 },
          used: { val: 37886 },
          onDemandCap: { val: 50000 },
          onDemandUsed: { val: 10000 },
          creditUsagePercent: 25.25,
          billingPeriodStart: "2026-12-01T00:00:00Z",
          billingPeriodEnd: "2026-12-08T00:00:00Z",
        },
        products: [
          { product: "GrokBuild", usagePercent: 18.5 },
          { product: "GrokChat", usagePercent: 6.75 },
        ],
      },
      "grok@example.com"
    );

    expect(rows).toEqual([
      {
        provider: "grok-build",
        accountKey: "grok@example.com",
        windowKey: "plan",
        unit: "label",
        rawJson: { label: "supergrok" },
      },
      {
        provider: "grok-build",
        accountKey: "grok@example.com",
        windowKey: "credits_pool",
        utilization: 0.2525,
        usedRaw: 37886,
        limitRaw: 150000,
        unit: "percent",
        resetsAt: "2026-12-08T00:00:00.000Z",
        rawJson: {
          used: 37886,
          limit: 150000,
          limit_window_seconds: 604800,
          products: [
            { product: "GrokBuild", usagePercent: 18.5 },
            { product: "GrokChat", usagePercent: 6.75 },
          ],
        },
      },
      {
        provider: "grok-build",
        accountKey: "grok@example.com",
        windowKey: "on_demand",
        utilization: 0.2,
        usedRaw: 10000,
        limitRaw: 50000,
        unit: "percent",
        resetsAt: "2026-12-08T00:00:00.000Z",
        rawJson: {
          used: 10000,
          limit: 50000,
          limit_window_seconds: 604800,
        },
      },
    ]);
  });

  it("falls back to used / limit ratio when creditUsagePercent is omitted and omits odd limit_window_seconds", () => {
    const rows = mapGrokBillingToSnapshots(
      {
        config: {
          weeklyLimit: { val: 1000 },
          used: { val: 250 },
          billingPeriodStart: "2026-12-01T00:00:00Z",
          billingPeriodEnd: "2026-12-07T23:59:59Z",
        },
      },
      "acct-1"
    );
    expect(rows).toEqual([
      {
        provider: "grok-build",
        accountKey: "acct-1",
        windowKey: "credits_pool",
        utilization: 0.25,
        usedRaw: 250,
        limitRaw: 1000,
        unit: "percent",
        resetsAt: "2026-12-07T23:59:59.000Z",
        rawJson: { used: 250, limit: 1000 },
      },
    ]);
  });
});

describe("createGrokBuildProvider", () => {
  it("sends required headers and sanitizes bearer tokens from error responses", async () => {
    const root = makeTempDir();
    mkdirSync(join(root, ".grok"), { recursive: true });
    const secretToken = "super-secret-oauth-jwt-xyz";
    writeFileSync(
      join(root, ".grok", "auth.json"),
      JSON.stringify({ "https://auth.x.ai::u1": { key: secretToken, auth_mode: "oauth", email: "a@x.ai" } })
    );

    const fetchMock = vi.fn(async () => {
      return new Response(JSON.stringify({ config: { creditUsagePercent: 12, billingPeriodEnd: "2026-12-14T00:00:00Z" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const provider = createGrokBuildProvider({ homeDir: root, fetchImpl: fetchMock as unknown as typeof fetch });
    expect(await provider.isConfigured()).toBe(true);
    const res = await provider.fetch();
    expect(res.error).toBeUndefined();
    expect(res.accountKey).toBe("a@x.ai");
    expect(res.snapshots).toHaveLength(1);
    expect(res.snapshots[0].utilization).toBe(0.12);

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${secretToken}`);
    expect(headers["x-xai-token-auth"]).toBe("xai-grok-cli");

    // Verify error sanitization never leaks secretToken
    const errProvider = createGrokBuildProvider({
      homeDir: root,
      fetchImpl: (async () => new Response(`bad token ${secretToken}`, { status: 401 })) as unknown as typeof fetch,
    });
    const errRes = await errProvider.fetch();
    expect(errRes.error?.code).toBe(401);
    expect(errRes.error?.message).not.toContain(secretToken);
    expect(errRes.error?.message).toContain("[REDACTED]");
  });
});
