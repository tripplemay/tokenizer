import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  authSession: { user: { id: "review-s4-user", role: "admin", email: "user@review.local" } } as unknown,
  cookieCalls: [] as Array<{ name: string; value: string; options: Record<string, unknown> }>,
  redirect: vi.fn((path: string) => {
    const err = new Error(`NEXT_REDIRECT:${path}`) as Error & { digest?: string };
    err.digest = `NEXT_REDIRECT;replace;${path};307;`;
    throw err;
  })
}));

vi.mock("@/auth", () => ({
  auth: async () => state.authSession
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    set: (name: string, value: string, options: Record<string, unknown>) => {
      state.cookieCalls.push({ name, value, options });
    },
    delete: vi.fn()
  })
}));

vi.mock("next/navigation", () => ({
  redirect: state.redirect
}));

vi.mock("next/cache", () => ({
  revalidateTag: vi.fn()
}));

import { prisma } from "@/server/db";
import { hashToken } from "@/server/tokens";
import { POST as adminLoginPost } from "../../../app/api/admin/login/route";
import { POST as cleanupPost } from "../../../app/api/admin/cleanup-claude-legacy/route";
import { POST as enrollTokensPost } from "../../../app/api/admin/enrollment-tokens/route";
import { POST as pricingReviewPost } from "../../../app/api/admin/pricing/review/route";
import { POST as pricingScanPost } from "../../../app/api/admin/pricing/scan/route";
import { POST as enrollPost } from "../../../app/api/devices/enroll/route";
import { PATCH as timezonePatch } from "../../../app/api/me/timezone/route";

const RUN_TAG = `review-s4-auth-${randomUUID().slice(0, 8)}`;

describe.skipIf(!process.env.BACKEND_REVIEW_DB_URL)("S4-R1 auth, enroll, and admin route probes", () => {
  beforeEach(() => {
    state.cookieCalls = [];
    state.redirect.mockClear();
    state.authSession = { user: { id: "review-s4-user", role: "admin", email: "user@review.local" } };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await prisma.enrollmentToken.deleteMany({ where: { userId: RUN_TAG } });
    await prisma.user.deleteMany({ where: { id: RUN_TAG } });
    await prisma.$disconnect();
  });

  it("reproduces S4-R1-08a: non-string enrollToken/device fields crash /api/devices/enroll instead of returning 400", async () => {
    const nonStringTokenReq = new NextRequest("http://localhost/api/devices/enroll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enrollToken: 12345, device: { id: "dev-1", name: "MyBox" } })
    });
    await expect(enrollPost(nonStringTokenReq)).rejects.toThrow(TypeError);

    const rawTok = `enroll_${RUN_TAG}`;
    await prisma.user.create({ data: { id: RUN_TAG, email: `${RUN_TAG}@example.com` } });
    await prisma.enrollmentToken.create({
      data: {
        userId: RUN_TAG,
        tokenHash: hashToken(rawTok),
        prefix: rawTok.slice(0, 16),
        expiresAt: new Date(Date.now() + 60_000)
      }
    });

    const nonStringDeviceIdReq = new NextRequest("http://localhost/api/devices/enroll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enrollToken: rawTok, device: { id: 12345, name: "MyBox" } })
    });
    await expect(enrollPost(nonStringDeviceIdReq)).rejects.toThrow();
  });

  it("reproduces S4-R1-08b: JSON null or non-string fields crash admin/enroll routes, and admin/login omits Secure behind TLS proxy", async () => {
    vi.stubEnv("ADMIN_TOKEN", "review-s4-admin-secret");

    // 1) JSON `null` bypasses `.catch(() => ({}))` and throws TypeError in multiple admin routes
    const nullAdminLogin = new NextRequest("http://localhost/api/admin/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "null"
    });
    await expect(adminLoginPost(nullAdminLogin)).rejects.toThrow(TypeError);

    const nonStringAdminLogin = new NextRequest("http://localhost/api/admin/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: 123 })
    });
    await expect(adminLoginPost(nonStringAdminLogin)).rejects.toThrow(TypeError);

    const nullEnrollToken = new NextRequest("http://localhost/api/admin/enrollment-tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "null"
    });
    await expect(enrollTokensPost(nullEnrollToken)).rejects.toThrow(TypeError);

    const badLabelEnrollToken = new NextRequest("http://localhost/api/admin/enrollment-tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: 123 })
    });
    await expect(enrollTokensPost(badLabelEnrollToken)).rejects.toThrow(TypeError);

    const badExpiryEnrollToken = new NextRequest("http://localhost/api/admin/enrollment-tokens", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expiresInMinutes: "not-a-number" })
    });
    await expect(enrollTokensPost(badExpiryEnrollToken)).rejects.toThrow();

    const nullPricingReview = new NextRequest("http://localhost/api/admin/pricing/review", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "null"
    });
    await expect(pricingReviewPost(nullPricingReview)).rejects.toThrow(TypeError);

    const nullPricingScan = new NextRequest("http://localhost/api/admin/pricing/scan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "null"
    });
    await expect(pricingScanPost(nullPricingScan)).rejects.toThrow(TypeError);

    const nullCleanup = new NextRequest("http://localhost/api/admin/cleanup-claude-legacy", {
      method: "POST",
      headers: { "content-type": "application/json", "x-admin-token": "review-s4-admin-secret" },
      body: "null"
    });
    await expect(cleanupPost(nullCleanup)).rejects.toThrow(TypeError);

    // 2) Behind reverse proxy with x-forwarded-proto: https, nextUrl.protocol is still "http:" -> cookie lacks Secure
    const proxiedHttpsLogin = new NextRequest("http://127.0.0.1:3010/api/admin/login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-proto": "https",
        host: "token.vpanel.cc"
      },
      body: JSON.stringify({ token: "review-s4-admin-secret" })
    });
    const loginRes = await adminLoginPost(proxiedHttpsLogin);
    expect(loginRes.status).toBe(200);
    expect(state.cookieCalls).toHaveLength(1);
    expect(state.cookieCalls[0].options.secure).toBe(false);
  });

  it("reproduces S4-R1-09: PATCH /api/me/timezone redirects to /login instead of returning 401 JSON when unauthenticated", async () => {
    state.authSession = null;

    const req = new Request("http://localhost/api/me/timezone", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ timezone: "Asia/Bangkok" })
    });

    await expect(timezonePatch(req)).rejects.toThrow("NEXT_REDIRECT:/login");
    expect(state.redirect).toHaveBeenCalledWith("/login");
  });
});
