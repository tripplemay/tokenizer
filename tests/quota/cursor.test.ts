import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createCursorProvider,
  mapCursorUsageToSnapshots,
  readCursorAuth,
} from "@/quota/cursor";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tokenizer-cursor-quota-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("readCursorAuth", () => {
  it("reads accessToken from ~/.cursor/auth.json safely", () => {
    const root = makeTempDir();
    mkdirSync(join(root, ".cursor"), { recursive: true });
    writeFileSync(
      join(root, ".cursor", "auth.json"),
      JSON.stringify({ accessToken: "cursor-jwt-1", email: "dev@cursor.sh", plan: "Premium" })
    );

    expect(readCursorAuth({ homeDir: root })).toEqual({
      accessToken: "cursor-jwt-1",
      accountKey: "dev@cursor.sh",
      planHint: "Premium",
    });
  });

  it("falls back readonly to Cursor IDE state.vscdb ItemTable", () => {
    const root = makeTempDir();
    const dbDir = join(root, "Library", "Application Support", "Cursor", "User", "globalStorage");
    mkdirSync(dbDir, { recursive: true });
    const dbPath = join(dbDir, "state.vscdb");
    const db = new Database(dbPath);
    db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
    db.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)").run("cursorAuth/accessToken", "ide-jwt-2");
    db.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)").run("cursorAuth/cachedEmail", "ide@cursor.sh");
    db.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)").run("cursorAuth/stripeMembershipType", "pro");
    db.close();

    expect(readCursorAuth({ homeDir: root, platform: "darwin" })).toEqual({
      accessToken: "ide-jwt-2",
      accountKey: "ide@cursor.sh",
      planHint: "pro",
    });
  });

  it("returns null gracefully when no file auth or DB exists", async () => {
    const root = makeTempDir();
    expect(readCursorAuth({ homeDir: root, platform: "darwin" })).toBeNull();
    const provider = createCursorProvider({ homeDir: root, platform: "darwin" });
    expect(await provider.isConfigured()).toBe(false);
  });
});

describe("mapCursorUsageToSnapshots", () => {
  it("maps planUsage and spendLimitUsage windows accurately", () => {
    const rows = mapCursorUsageToSnapshots(
      {
        billingCycleStart: "1796083200000",
        billingCycleEnd: "1798761600000",
        planUsage: {
          totalSpend: 1200,
          includedSpend: 1200,
          limit: 6000,
          autoSpend: 300,
          autoLimit: 2000,
          apiSpend: 900,
          apiLimit: 4000,
          autoPercentUsed: 15,
          apiPercentUsed: 22.5,
          totalPercentUsed: 20,
        },
        spendLimitUsage: {
          individualUsed: 250,
          individualRemaining: 750,
          limitType: "user",
        },
      },
      "dev@cursor.sh",
      "Premium"
    );

    expect(rows).toEqual([
      {
        provider: "cursor",
        accountKey: "dev@cursor.sh",
        windowKey: "plan",
        unit: "label",
        rawJson: { label: "Premium" },
      },
      {
        provider: "cursor",
        accountKey: "dev@cursor.sh",
        windowKey: "plan_included",
        utilization: 0.2,
        usedRaw: 1200,
        limitRaw: 6000,
        unit: "percent",
        resetsAt: new Date(1798761600000).toISOString(),
        rawJson: { limit_window_seconds: 2678400 },
      },
      {
        provider: "cursor",
        accountKey: "dev@cursor.sh",
        windowKey: "plan_auto",
        utilization: 0.15,
        usedRaw: 300,
        limitRaw: 2000,
        unit: "percent",
        resetsAt: new Date(1798761600000).toISOString(),
        rawJson: { limit_window_seconds: 2678400 },
      },
      {
        provider: "cursor",
        accountKey: "dev@cursor.sh",
        windowKey: "plan_api",
        utilization: 0.225,
        usedRaw: 900,
        limitRaw: 4000,
        unit: "percent",
        resetsAt: new Date(1798761600000).toISOString(),
        rawJson: { limit_window_seconds: 2678400 },
      },
      {
        provider: "cursor",
        accountKey: "dev@cursor.sh",
        windowKey: "on_demand",
        utilization: 0.25,
        usedRaw: 250,
        limitRaw: 1000,
        unit: "usd_cents",
        resetsAt: new Date(1798761600000).toISOString(),
        rawJson: {
          limitType: "user",
          usedCents: 250,
          remainingCents: 750,
          limitCents: 1000,
          limit_window_seconds: 2678400,
        },
      },
    ]);
  });
});

describe("createCursorProvider", () => {
  it("calls GetCurrentPeriodUsage with ConnectRPC header and sanitizes tokens on HTTP failure", async () => {
    const root = makeTempDir();
    mkdirSync(join(root, ".cursor"), { recursive: true });
    const secretJwt = "secret-cursor-jwt-999";
    writeFileSync(
      join(root, ".cursor", "auth.json"),
      JSON.stringify({ accessToken: secretJwt, email: "u@cursor.sh" })
    );

    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          billingCycleEnd: 1798761600000,
          planUsage: { totalPercentUsed: 35 },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });

    const provider = createCursorProvider({ homeDir: root, fetchImpl: fetchMock as unknown as typeof fetch });
    expect(await provider.isConfigured()).toBe(true);
    const res = await provider.fetch();
    expect(res.error).toBeUndefined();
    expect(res.snapshots[0].utilization).toBe(0.35);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage");
    expect(init.method).toBe("POST");
    expect(init.body).toBe("{}");
    const headers = init.headers as Record<string, string>;
    expect(headers["connect-protocol-version"]).toBe("1");
    expect(headers.authorization).toBe(`Bearer ${secretJwt}`);

    const errProvider = createCursorProvider({
      homeDir: root,
      fetchImpl: (async () => new Response(`rejected ${secretJwt}`, { status: 403 })) as unknown as typeof fetch,
    });
    const errRes = await errProvider.fetch();
    expect(errRes.error?.code).toBe(403);
    expect(errRes.error?.message).not.toContain(secretJwt);
    expect(errRes.error?.message).toContain("[REDACTED]");
  });
});
