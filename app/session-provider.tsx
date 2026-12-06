"use client";

import type { Session } from "next-auth";
import { SessionProvider } from "next-auth/react";

export function authProviderKey(session: Session | null | undefined): string {
  return session?.user?.id ?? "anon";
}

// Wraps the app so client-side useSession() receives the server-resolved
// session immediately on hydration without an initial /api/auth/session round
// trip. Keying by user identity ensures login/logout transitions reset the
// provider cleanly, while refetchOnWindowFocus={false} prevents transient DB
// contention from reverting an authenticated navbar back to "登录".
export function AuthProvider({
  session,
  children
}: {
  session: Session | null;
  children: React.ReactNode;
}) {
  return (
    <SessionProvider
      key={authProviderKey(session)}
      session={session}
      refetchOnWindowFocus={false}
    >
      {children}
    </SessionProvider>
  );
}
