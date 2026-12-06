import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runConfiguredProviders } from "@/quota/registry";
import type { QuotaProvider } from "@/quota/types";

const tempDirs: string[] = [];
const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  process.env.HOME = originalHome;
  process.env.USERPROFILE = originalUserProfile;
  vi.unstubAllGlobals();
  vi.resetModules();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("S6b-R1 quota probes", () => {
  it("reproduces S6b-R1-06: runConfiguredProviders runs providers sequentially instead of concurrently", async () => {
    const order: string[] = [];
    const delayMs = 60;
    const makeDelayedProvider = (id: string): QuotaProvider => ({
      id,
      async isConfigured() {
        return true;
      },
      async fetch() {
        order.push(`${id}:start`);
        await new Promise((r) => setTimeout(r, delayMs));
        order.push(`${id}:end`);
        return {
          accountKey: "acct-1",
          snapshots: [{ provider: id, accountKey: "acct-1", windowKey: "w1", utilization: 0.5 }],
        };
      },
    });

    const t0 = performance.now();
    const res = await runConfiguredProviders([
      makeDelayedProvider("p1"),
      makeDelayedProvider("p2"),
      makeDelayedProvider("p3"),
      makeDelayedProvider("p4"),
    ]);
    const elapsedMs = performance.now() - t0;

    expect(res.snapshots).toHaveLength(4);
    // Defect: p1 finishes completely before p2 starts, summing all 4 delays (~240ms instead of ~60ms)
    expect(order).toEqual([
      "p1:start",
      "p1:end",
      "p2:start",
      "p2:end",
      "p3:start",
      "p3:end",
      "p4:start",
      "p4:end",
    ]);
    expect(elapsedMs).toBeGreaterThanOrEqual(delayMs * 3.5);
  });

  it("reproduces S6b-R1-07a: codexChatgptProvider leaks raw accessToken and untruncated body in HTTP/fetch errors", async () => {
    const fakeHome = makeTempDir("s6b-r1-codex-secret-");
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    mkdirSync(join(fakeHome, ".codex"), { recursive: true });
    const secretToken = "sk-codex-super-secret-bearer-token-999";
    writeFileSync(
      join(fakeHome, ".codex", "auth.json"),
      JSON.stringify({ tokens: { access_token: secretToken, account_id: "acct-hdr-1" } })
    );

    const longPrefix = "X".repeat(2000);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(`${longPrefix} rejected bearer ${secretToken}`, { status: 401 }))
    );

    vi.resetModules();
    const { codexChatgptProvider } = await import("@/quota/codex-chatgpt");
    const result = await codexChatgptProvider.fetch();

    expect(result.error?.code).toBe(401);
    // Defect 1: raw accessToken is NOT redacted (unlike cursor.ts & grok-build.ts)
    expect(result.error?.message).toContain(secretToken);
    // Defect 2: error body is NOT truncated (unlike cursor.ts & grok-build.ts 300-char cap)
    expect(result.error?.message.length).toBeGreaterThan(2000);
    // Defect 3: error-path accountKey omits auth.tokens.accountId
    expect(result.accountKey).toBeNull();
  });

  it("reproduces S6b-R1-07b: codexChatgptProvider crashes on non-numeric resets_at and emits unclamped/NaN utilization", async () => {
    const fakeHome = makeTempDir("s6b-r1-codex-parse-");
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    mkdirSync(join(fakeHome, ".codex"), { recursive: true });
    writeFileSync(
      join(fakeHome, ".codex", "auth.json"),
      JSON.stringify({ tokens: { access_token: "tok-1", account_id: "acct-1" } })
    );

    // Case 1: non-numeric resets_at string crashes mapResponseToSnapshots with RangeError, discarding ALL windows
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            account_id: "acct-1",
            plan_type: "pro",
            rate_limit: {
              primary_window: { used_percent: 40, resets_at: "2026-12-07T00:00:00Z" },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      )
    );
    vi.resetModules();
    const mod1 = await import("@/quota/codex-chatgpt");
    const crashRes = await mod1.codexChatgptProvider.fetch();
    expect(crashRes.snapshots).toEqual([]);
    expect(crashRes.error?.code).toBe("fetch_error");
    expect(crashRes.error?.message).toMatch(/Invalid time value/i);

    // Case 2: non-numeric used_percent emits utilization=NaN, and resets_at=0 emits 1970 epoch sentinel
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            account_id: "acct-1",
            rate_limit: {
              primary_window: { used_percent: "N/A", resets_at: 0 },
              secondary_window: { used_percent: 12000, resets_at: 1790000000 },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      )
    );
    vi.resetModules();
    const mod2 = await import("@/quota/codex-chatgpt");
    const badRes = await mod2.codexChatgptProvider.fetch();
    expect(badRes.snapshots).toHaveLength(2);
    expect(Number.isNaN(badRes.snapshots[0].utilization)).toBe(true);
    expect(badRes.snapshots[0].resetsAt).toBe("1970-01-01T00:00:00.000Z");
    // Unclamped utilization=120 overflows Postgres @db.Decimal(6, 4) (max 99.9999)
    expect(badRes.snapshots[1].utilization).toBe(120);
  });
});
