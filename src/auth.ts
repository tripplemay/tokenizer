import NextAuth, { type DefaultSession, type NextAuthConfig } from "next-auth";
import { PrismaAdapter } from "@auth/prisma-adapter";
import Resend from "next-auth/providers/resend";
import { prisma } from "@/server/db";
import { resolveAuthSecret } from "@/server/auth-secret";
import { shapeClientSession } from "@/shared/auth-session-shape";

// Auth.js v5 root config. The framework hands us:
//   * handlers — mounted at /api/auth/[...nextauth]/route.ts
//   * auth()    — server-side helper to read the current session inside
//                 server components, server actions, and route handlers
//   * signIn / signOut — programmatic helpers (used by /login etc.)
//
// Phase 1b ships the wiring but does NOT yet require login on existing
// routes — that lands in 1c–1e. Once AUTH_RESEND_KEY is set in the server
// env, magic-link email starts working immediately.

// Module augmentation so `session.user.id` / `session.user.role` typecheck.
declare module "next-auth" {
  interface Session {
    user: {
      id: string;
      role: string;
    } & DefaultSession["user"];
  }
  interface User {
    role?: string;
  }
}

const resendKey = process.env.AUTH_RESEND_KEY;
const emailFrom = process.env.AUTH_EMAIL_FROM ?? "no-reply@token.vpanel.cc";

const providers: NextAuthConfig["providers"] = [];
if (resendKey) {
  providers.push(
    Resend({
      apiKey: resendKey,
      from: emailFrom
    })
  );
}

export const { handlers, signIn, signOut, auth } = NextAuth({
  secret: resolveAuthSecret(),
  adapter: PrismaAdapter(prisma),
  providers,
  // DB-backed sessions (rather than JWT). Cookie holds only the session id;
  // every request server-side resolves the real session row, which means
  // logout / revocation is instant and there's no stale JWT problem.
  session: { strategy: "database" },
  pages: {
    signIn: "/login",
    verifyRequest: "/login/verify"
  },
  callbacks: {
    session({ session, user }) {
      return shapeClientSession(session, user);
    }
  }
});
