export type ClientSessionUser = {
  id: string;
  email: string | null;
  name: string | null;
  image: string | null;
  role: string;
};

export type ClientSession = {
  expires: string;
  user: ClientSessionUser;
};

/**
 * Whitelist-shape the Auth.js session object so database-backed sessionToken
 * and internal Prisma User fields never leak to /api/auth/session or RSC props.
 */
export function shapeClientSession(
  session: { expires: Date | string },
  user: {
    id: string;
    email?: string | null;
    name?: string | null;
    image?: string | null;
    role?: string | null;
  }
): ClientSession {
  return {
    expires:
      session.expires instanceof Date ? session.expires.toISOString() : String(session.expires),
    user: {
      id: user.id,
      email: user.email ?? null,
      name: user.name ?? null,
      image: user.image ?? null,
      role: user.role ?? "user"
    }
  };
}
