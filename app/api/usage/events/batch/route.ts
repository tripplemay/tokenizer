import { NextRequest } from "next/server";
import { authenticateDeviceToken, forbidden, unauthorized } from "@/server/auth";
import { ingestUsageEvents } from "@/server/ingest";
import { maybeTriggerPriceLookup } from "@/server/pricing/trigger";
import { BatchUsageRequest } from "@/shared/usage";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const token = await authenticateDeviceToken(request);
  if (!token) return unauthorized();

  let body: BatchUsageRequest;
  try {
    body = (await request.json()) as BatchUsageRequest;
  } catch {
    return Response.json({ error: "invalid JSON body" }, { status: 400 });
  }
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    typeof body.device?.id !== "string" ||
    body.device.id.length === 0 ||
    typeof body.device?.name !== "string" ||
    body.device.name.length === 0 ||
    !Array.isArray(body.events)
  ) {
    return Response.json({ error: "device and events are required" }, { status: 400 });
  }
  if (body.device.id !== token.deviceId) return forbidden("device token does not match device");

  // Display timezone is managed exclusively by the browser/user preference
  // (BL-TIMEZONE-UNIFY-V1); ignore legacy body.timezone from older agents.
  const result = await ingestUsageEvents(body.events, body.device, token.id, token.userId);

  // Event-driven auto-pricing: kick off an out-of-band lookup for any brand-new
  // unpriced models this batch introduced. after() runs post-response so the
  // external HTTP never delays the client's upload; no-op unless auto-pricing
  // is enabled.
  if (result.newModelKeys && result.newModelKeys.length > 0) {
    await maybeTriggerPriceLookup(result.newModelKeys);
  }

  return Response.json(result);
}
