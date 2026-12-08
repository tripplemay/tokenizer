import { NextRequest } from "next/server";
import { authenticateDeviceToken, unauthorized } from "@/server/auth";
import {
  HARNESS_API_MAX_BYTES,
  HarnessApiInputError,
  harnessInputErrorResponse,
  readBoundedJson
} from "@/server/harness-mode-intent-api";
import {
  parseHarnessRelayAgentIdentity,
  withHarnessRelayIdentity
} from "@/server/harness-relay-identity";
import {
  parseSessionEventsPayload,
  persistHarnessSessionEvents
} from "@/server/harness-session-events";
import {
  isSerializationFailure,
  serializationConflictResponse
} from "@/server/serializable-transaction";
import { MIN_LIVE_SESSION_AGENT_FEATURE_VERSION } from "@/shared/agent-feature-version";

export const dynamic = "force-dynamic";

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

  if (!identity || identity.featureVersion < MIN_LIVE_SESSION_AGENT_FEATURE_VERSION) {
    return Response.json(
      {
        error: "agent capability >= 10 is required for live session reporting",
        code: "agent_upgrade_required"
      },
      { status: 409 }
    );
  }

  let payload;
  try {
    const raw = await readBoundedJson(request, HARNESS_API_MAX_BYTES);
    payload = parseSessionEventsPayload(raw);
  } catch (error) {
    if (error instanceof HarnessApiInputError) return harnessInputErrorResponse(error);
    if (isSerializationFailure(error)) return serializationConflictResponse();
    throw error;
  }

  try {
    const result = await withHarnessRelayIdentity(token, identity, ({ tx, now }) =>
      persistHarnessSessionEvents(tx, token, payload, now)
    );
    return Response.json({ ok: true, ...result });
  } catch (error) {
    if (error instanceof HarnessApiInputError) return harnessInputErrorResponse(error);
    if (isSerializationFailure(error)) return serializationConflictResponse();
    throw error;
  }
}
