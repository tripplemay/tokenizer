import { NextRequest } from "next/server";
import { authenticateDeviceToken, unauthorized } from "@/server/auth";
import {
  HARNESS_API_MAX_BYTES,
  HarnessApiInputError,
  harnessInputErrorResponse,
  readBoundedJson
} from "@/server/harness-mode-intent-api";
import { parseHarnessRelayAgentIdentity, withHarnessRelayIdentity } from "@/server/harness-relay-identity";
import { isSerializationFailure, serializationConflictResponse } from "@/server/serializable-transaction";
import { HARNESS_STEERING_ACTIVE_STATUSES, parseRelaySteeringAckBody } from "@/shared/harness-steering";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const token = await authenticateDeviceToken(request);
  if (!token) return unauthorized();

  let identity;
  try {
    identity = parseHarnessRelayAgentIdentity(request);
  } catch (error) {
    if (error instanceof HarnessApiInputError) return harnessInputErrorResponse(error);
    if (isSerializationFailure(error)) return serializationConflictResponse();
    throw error;
  }

  try {
    const result = await withHarnessRelayIdentity(token, identity, async ({ tx, now }) => {
      const projectScope = { deviceId: token.deviceId, userId: token.userId };
      const projects = await tx.harnessProject.findMany({
        where: projectScope,
        select: { id: true, repoKey: true },
        orderBy: { createdAt: "asc" },
        take: 100
      });

      if (projects.length === 0) {
        return { projects: [] };
      }

      await tx.harnessSteeringDirective.updateMany({
        where: {
          userId: token.userId,
          harnessProject: projectScope,
          status: { in: [...HARNESS_STEERING_ACTIVE_STATUSES] },
          expiresAt: { lte: now }
        },
        data: { status: "expired" }
      });

      const activeRows = await tx.harnessSteeringDirective.findMany({
        where: {
          userId: token.userId,
          harnessProject: projectScope,
          status: { in: [...HARNESS_STEERING_ACTIVE_STATUSES] },
          expiresAt: { gt: now },
          signature: { not: "" }
        },
        orderBy: { createdAt: "desc" },
        take: 100
      });

      const activeByProject = new Map<string, (typeof activeRows)[number]>();
      for (const row of activeRows) {
        if (!activeByProject.has(row.harnessProjectId)) {
          activeByProject.set(row.harnessProjectId, row);
        }
      }

      return {
        projects: projects.map((project) => {
          const directive = activeByProject.get(project.id);
          return {
            harnessProjectId: project.id,
            repoKey: project.repoKey,
            activeDirective: directive
              ? {
                  directiveId: directive.directiveId,
                  status: directive.status,
                  envelope: {
                    ...(directive.payload as Record<string, unknown>),
                    sig: directive.signature
                  }
                }
              : null
          };
        })
      };
    });
    return Response.json(result);
  } catch (error) {
    if (error instanceof HarnessApiInputError) return harnessInputErrorResponse(error);
    if (isSerializationFailure(error)) return serializationConflictResponse();
    throw error;
  }
}

export async function POST(request: NextRequest) {
  const token = await authenticateDeviceToken(request);
  if (!token) return unauthorized();

  let identity;
  try {
    identity = parseHarnessRelayAgentIdentity(request);
  } catch (error) {
    if (error instanceof HarnessApiInputError) return harnessInputErrorResponse(error);
    if (isSerializationFailure(error)) return serializationConflictResponse();
    throw error;
  }

  let rawBody: unknown;
  try {
    rawBody = await readBoundedJson(request, HARNESS_API_MAX_BYTES);
  } catch (error) {
    if (error instanceof HarnessApiInputError) return harnessInputErrorResponse(error);
    if (isSerializationFailure(error)) return serializationConflictResponse();
    throw error;
  }

  const parsed = parseRelaySteeringAckBody(rawBody);
  if (!parsed.ok) {
    return Response.json({ error: parsed.reason, code: parsed.code }, { status: 400 });
  }
  const ack = parsed.value;

  try {
    const result = await withHarnessRelayIdentity(token, identity, async ({ tx, now }) => {
      const directive = await tx.harnessSteeringDirective.findFirst({
        where: {
          directiveId: ack.directiveId,
          userId: token.userId,
          harnessProject: { deviceId: token.deviceId, userId: token.userId }
        },
        select: {
          id: true,
          directiveId: true,
          status: true,
          expiresAt: true
        }
      });
      if (!directive) {
        return { status: 404, body: { error: "steering directive not found", code: "not_found" } };
      }

      if (ack.outcome === "delivered") {
        if (directive.status === "delivered") {
          return { status: 200, body: { ok: true, directiveId: directive.directiveId, status: "delivered", idempotent: true } };
        }
        if (directive.status !== "pending" || directive.expiresAt.getTime() <= now.getTime()) {
          return { status: 409, body: { error: "steering directive is no longer active", code: "invalid_transition" } };
        }
        const updated = await tx.harnessSteeringDirective.updateMany({
          where: { id: directive.id, userId: token.userId, status: "pending" },
          data: { status: "delivered", deliveredAt: now }
        });
        if (updated.count !== 1) {
          return { status: 409, body: { error: "steering directive state changed; retry", code: "state_conflict" } };
        }
        return { status: 200, body: { ok: true, directiveId: directive.directiveId, status: "delivered", idempotent: false } };
      }

      // Agent rejected invalid/untrusted steering envelope fail-closed.
      if (directive.status === "revoked" || directive.status === "expired") {
        return { status: 200, body: { ok: true, directiveId: directive.directiveId, status: directive.status, idempotent: true } };
      }
      await tx.harnessSteeringDirective.updateMany({
        where: {
          id: directive.id,
          userId: token.userId,
          status: { in: [...HARNESS_STEERING_ACTIVE_STATUSES] }
        },
        data: { status: "revoked", revokedAt: now }
      });
      return {
        status: 200,
        body: { ok: true, directiveId: directive.directiveId, status: "revoked", rejected: true }
      };
    });
    return Response.json(result.body, { status: result.status });
  } catch (error) {
    if (error instanceof HarnessApiInputError) return harnessInputErrorResponse(error);
    if (isSerializationFailure(error)) return serializationConflictResponse();
    throw error;
  }
}
