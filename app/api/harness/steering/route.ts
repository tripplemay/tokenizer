import { randomBytes, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { auth } from "@/auth";
import { prisma } from "@/server/db";
import {
  HARNESS_API_MAX_BYTES,
  HarnessApiInputError,
  harnessInputErrorResponse,
  readBoundedJson
} from "@/server/harness-mode-intent-api";
import {
  HarnessSigningKeyMissingError,
  signHarnessPayload,
  signingKeyReady
} from "@/server/harness-sign";
import {
  SERIALIZABLE_TX_OPTIONS,
  isSerializationFailure,
  retrySerializableTransaction,
  serializationConflictResponse
} from "@/server/serializable-transaction";
import { MIN_STEERING_AGENT_FEATURE_VERSION } from "@/shared/agent-feature-version";
import {
  HARNESS_STEERING_ACTIVE_STATUSES,
  isHarnessSteeringKind,
  isHarnessSteeringStatus,
  parseIssueSteeringBody,
  parseRevokeSteeringInput,
  type HarnessSteeringDirectiveSummary,
  type HarnessSteeringPayload
} from "@/shared/harness-steering";

export const dynamic = "force-dynamic";
const MAX_LIST_DIRECTIVES = 25;

function unauthorized() {
  return Response.json({ error: "unauthorized" }, { status: 401 });
}

function notFound() {
  return Response.json({ error: "harness project not found" }, { status: 404 });
}

function serializeDirective(row: {
  id: string;
  directiveId: string;
  kind: string;
  targetBatch: string | null;
  reason: string;
  status: string;
  issuedBy: string;
  issuedAt: Date;
  expiresAt: Date;
  deliveredAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}): HarnessSteeringDirectiveSummary {
  return {
    id: row.id,
    directiveId: row.directiveId,
    kind: isHarnessSteeringKind(row.kind) ? row.kind : "note",
    targetBatch: row.targetBatch,
    reason: row.reason,
    status: isHarnessSteeringStatus(row.status) ? row.status : "expired",
    issuedBy: row.issuedBy,
    issuedAt: row.issuedAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    deliveredAt: row.deliveredAt ? row.deliveredAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString()
  };
}

export async function GET(request: Request) {
  const session = await auth();
  if (!session?.user?.id) return unauthorized();

  const url = new URL(request.url);
  const projectId = url.searchParams.get("projectId")?.trim();
  if (!projectId) {
    return Response.json({ error: "projectId query parameter is required", code: "invalid_project_id" }, { status: 400 });
  }

  const project = await prisma.harnessProject.findFirst({
    where: { id: projectId, userId: session.user.id },
    select: {
      id: true,
      device: { select: { userId: true, agentFeatureVersion: true } }
    }
  });
  if (!project || project.device.userId !== session.user.id) return notFound();

  const now = new Date();
  await prisma.harnessSteeringDirective.updateMany({
    where: {
      harnessProjectId: project.id,
      userId: session.user.id,
      status: { in: [...HARNESS_STEERING_ACTIVE_STATUSES] },
      expiresAt: { lte: now }
    },
    data: { status: "expired" }
  });

  const rows = await prisma.harnessSteeringDirective.findMany({
    where: { harnessProjectId: project.id, userId: session.user.id },
    orderBy: { createdAt: "desc" },
    take: MAX_LIST_DIRECTIVES
  });

  const deviceFeatureVersion = project.device.agentFeatureVersion ?? null;
  return Response.json({
    directives: rows.map(serializeDirective),
    signingKeyReady: signingKeyReady(),
    deviceFeatureVersion,
    minSteeringFeatureVersion: MIN_STEERING_AGENT_FEATURE_VERSION,
    steeringSupported: (deviceFeatureVersion ?? 0) >= MIN_STEERING_AGENT_FEATURE_VERSION
  });
}

export async function POST(request: Request) {
  const session = await auth();
  if (!session?.user?.id) return unauthorized();

  let rawBody: unknown;
  try {
    rawBody = await readBoundedJson(request, HARNESS_API_MAX_BYTES);
  } catch (error) {
    if (error instanceof HarnessApiInputError) return harnessInputErrorResponse(error);
    throw error;
  }

  const parsed = parseIssueSteeringBody(rawBody);
  if (!parsed.ok) {
    return Response.json({ error: parsed.reason, code: parsed.code }, { status: 400 });
  }
  const input = parsed.value;

  if (!signingKeyReady()) {
    return Response.json(
      { error: "steering signing is unavailable", code: "signing_unavailable" },
      { status: 503 }
    );
  }

  const project = await prisma.harnessProject.findFirst({
    where: { id: input.projectId, userId: session.user.id },
    select: {
      id: true,
      repoKey: true,
      device: { select: { userId: true, agentFeatureVersion: true } }
    }
  });
  if (!project || project.device.userId !== session.user.id) return notFound();

  if ((project.device.agentFeatureVersion ?? 0) < MIN_STEERING_AGENT_FEATURE_VERSION) {
    return Response.json(
      {
        error: `device agent feature version ${MIN_STEERING_AGENT_FEATURE_VERSION} or newer is required`,
        code: "agent_upgrade_required"
      },
      { status: 409 }
    );
  }

  const issuedBy = (session.user.email || session.user.name || session.user.id).trim();
  if (!issuedBy || issuedBy.length > 256) {
    return Response.json({ error: "session identity is not usable", code: "invalid_identity" }, { status: 409 });
  }

  const now = new Date();
  const expiresAt = new Date(now.getTime() + input.ttlMinutes * 60_000);
  const directiveId = randomUUID();
  const payload: HarnessSteeringPayload = {
    schema_version: 1,
    directive_id: directiveId,
    project_id: project.id,
    repo_key: project.repoKey,
    kind: input.kind,
    target_batch: input.targetBatch,
    reason: input.reason,
    issuer: issuedBy,
    issued_at: now.toISOString(),
    expires_at: expiresAt.toISOString(),
    nonce: randomBytes(12).toString("hex")
  };

  let signature: string;
  try {
    signature = signHarnessPayload(payload);
  } catch (error) {
    if (error instanceof HarnessSigningKeyMissingError) {
      return Response.json(
        { error: "steering signing is unavailable", code: "signing_unavailable" },
        { status: 503 }
      );
    }
    throw error;
  }

  let created;
  try {
    created = await retrySerializableTransaction(() =>
      prisma.$transaction(async (tx) => {
        // Supersede any previously active directive on this project so local
        // `.claude/console/steering.json` has a single unambiguous active envelope.
        await tx.harnessSteeringDirective.updateMany({
          where: {
            harnessProjectId: project.id,
            userId: session.user.id,
            status: { in: [...HARNESS_STEERING_ACTIVE_STATUSES] }
          },
          data: { status: "revoked", revokedAt: now }
        });

        return tx.harnessSteeringDirective.create({
          data: {
            userId: session.user.id,
            harnessProjectId: project.id,
            directiveId,
            kind: payload.kind,
            targetBatch: payload.target_batch,
            reason: payload.reason,
            status: "pending",
            issuedBy,
            payload: payload as Prisma.InputJsonValue,
            signature,
            issuedAt: now,
            expiresAt
          }
        });
      }, SERIALIZABLE_TX_OPTIONS)
    );
  } catch (error) {
    if (isSerializationFailure(error)) return serializationConflictResponse();
    throw error;
  }

  return Response.json({ directive: serializeDirective(created) }, { status: 201 });
}

export async function DELETE(request: Request) {
  const session = await auth();
  if (!session?.user?.id) return unauthorized();

  const url = new URL(request.url);
  const queryDirectiveId = url.searchParams.get("directiveId");
  let body: unknown = null;
  if (!queryDirectiveId) {
    try {
      body = await readBoundedJson(request, HARNESS_API_MAX_BYTES);
    } catch (error) {
      if (error instanceof HarnessApiInputError) return harnessInputErrorResponse(error);
      throw error;
    }
  }

  const parsed = parseRevokeSteeringInput(queryDirectiveId, body);
  if (!parsed.ok) {
    return Response.json({ error: parsed.reason, code: parsed.code }, { status: 400 });
  }
  const { directiveId } = parsed.value;

  const existing = await prisma.harnessSteeringDirective.findFirst({
    where: { directiveId, userId: session.user.id },
    select: { id: true, status: true }
  });
  if (!existing) {
    return Response.json({ error: "steering directive not found", code: "not_found" }, { status: 404 });
  }

  if (existing.status === "revoked" || existing.status === "expired") {
    return Response.json({ ok: true, directiveId, status: existing.status, idempotent: true });
  }

  const now = new Date();
  await prisma.harnessSteeringDirective.updateMany({
    where: {
      id: existing.id,
      userId: session.user.id,
      status: { in: [...HARNESS_STEERING_ACTIVE_STATUSES] }
    },
    data: { status: "revoked", revokedAt: now }
  });

  return Response.json({ ok: true, directiveId, status: "revoked", idempotent: false });
}
