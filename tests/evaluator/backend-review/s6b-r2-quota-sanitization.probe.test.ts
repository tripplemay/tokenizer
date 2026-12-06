import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createCursorProvider } from "@/quota/cursor";
import { createGrokBuildProvider } from "@/quota/grok-build";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("S6b-R2 quota provider sanitization probes", () => {
  it("reproduces S6b-R2-03: cursorProvider and grokBuildProvider slice HTTP error body before sanitizeMessage, leaking truncated JWT prefixes", async () => {
    const homeDir = makeTempDir("s6b-r2-quota-redact-");
    const secretJwt =
      "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyIsImV4cCI6MTkwMDAwMDAwMH0.signature_tail_999";
    const tokenPrefix = secretJwt.slice(0, 20);

    // Error body places the token across the 300-char slice boundary
    const bodyWithBoundaryToken = `${"E".repeat(260)} rejected token: ${secretJwt}`;

    // 1) Cursor provider
    mkdirSync(join(homeDir, ".cursor"), { recursive: true });
    writeFileSync(
      join(homeDir, ".cursor", "auth.json"),
      JSON.stringify({ accessToken: secretJwt, email: "u@cursor.sh" })
    );
    const cursorProvider = createCursorProvider({
      homeDir,
      fetchImpl: (async () => new Response(bodyWithBoundaryToken, { status: 401 })) as unknown as typeof fetch,
    });
    const cursorRes = await cursorProvider.fetch();
    expect(cursorRes.error?.code).toBe(401);
    // Defect: text.slice(0, 300) truncated the token before sanitizeMessage matched it, leaking tokenPrefix
    expect(cursorRes.error?.message).toContain(tokenPrefix);
    expect(cursorRes.error?.message).not.toContain("[REDACTED]");

    // 2) Grok Build provider
    mkdirSync(join(homeDir, ".grok"), { recursive: true });
    writeFileSync(
      join(homeDir, ".grok", "auth.json"),
      JSON.stringify({
        "https://auth.x.ai::u1": { key: secretJwt, auth_mode: "oauth", email: "u@x.ai" },
      })
    );
    const grokProvider = createGrokBuildProvider({
      homeDir,
      fetchImpl: (async () => new Response(bodyWithBoundaryToken, { status: 401 })) as unknown as typeof fetch,
    });
    const grokRes = await grokProvider.fetch();
    expect(grokRes.error?.code).toBe(401);
    expect(grokRes.error?.message).toContain(tokenPrefix);
    expect(grokRes.error?.message).not.toContain("[REDACTED]");
  });
});
