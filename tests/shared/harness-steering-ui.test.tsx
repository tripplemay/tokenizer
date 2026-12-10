import { createTranslator } from "next-intl";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MIN_STEERING_AGENT_FEATURE_VERSION } from "@/shared/agent-feature-version";
import { pickClientMessages } from "@/shared/client-messages";
import { mergeLiveTimeline } from "@/shared/harness-live";

const enMessages = JSON.parse(readFileSync(resolve("messages/en.json"), "utf8")) as Record<string, unknown>;
const zhMessages = JSON.parse(readFileSync(resolve("messages/zh-CN.json"), "utf8")) as Record<string, unknown>;

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

vi.mock("next-intl", async () => {
  const actual = await vi.importActual<typeof import("next-intl")>("next-intl");
  const translator = actual.createTranslator({
    locale: "en",
    messages: enMessages as never,
    namespace: "harness.steering",
  });
  return {
    ...actual,
    useTranslations: () => translator,
  };
});

function flatKeys(obj: unknown, prefix = ""): string[] {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [prefix];
  const entries = Object.entries(obj as Record<string, unknown>);
  return entries.flatMap(([k, v]) => flatKeys(v, prefix ? `${prefix}.${k}` : k)).sort();
}

describe("BL-STEERING-V1 F004 UI, timeline merge & i18n contracts", () => {
  it("keeps 100% key symmetry under harness.steering/live/activity and exposes harness.steering via pickClientMessages", () => {
    const enSteering = (enMessages.harness as Record<string, unknown>).steering;
    const zhSteering = (zhMessages.harness as Record<string, unknown>).steering;
    expect(flatKeys(enSteering)).toEqual(flatKeys(zhSteering));

    const clientEn = pickClientMessages(enMessages as never) as { harness?: Record<string, unknown> };
    const clientZh = pickClientMessages(zhMessages as never) as { harness?: Record<string, unknown> };
    expect(clientEn.harness?.steering).toEqual(enSteering);
    expect(clientZh.harness?.steering).toEqual(zhSteering);
  });

  it("preserves mergeLiveTimeline 2-arg/3-arg numeric callers and sanitizes merged steering entries", () => {
    const events = [
      {
        id: "ev-1",
        seq: 1,
        kind: "head_advance",
        batch: "BL-STEERING-V1",
        feature: "F001",
        fromValue: "abc",
        toValue: "def",
        detail: "commit",
        occurredAt: "2026-12-10T01:00:00Z",
      },
    ];
    const transitions = [
      {
        id: "tr-1",
        fromStatus: "planning",
        toStatus: "building",
        fromBatch: "BL-STEERING-V1",
        toBatch: "BL-STEERING-V1",
        batchBoundary: false,
        fixRounds: 0,
        headSha: "0123456789abcdef0123456789abcdef01234567",
        observedAt: "2026-12-10T00:50:00Z",
      },
    ];
    const legacy = mergeLiveTimeline(events, transitions, 1);
    expect(legacy).toHaveLength(1);
    expect(legacy[0]?.id).toBe("session:ev-1");

    const merged = mergeLiveTimeline(events, transitions, 100, [
      {
        id: "st-1",
        directiveId: "dir-1",
        kind: "pause",
        targetBatch: "BL-STEERING-V1",
        reason: "Bearer secret-token-value",
        status: "pending",
        issuedBy: "op@example.com",
        issuedAt: "2026-12-10T01:05:00Z",
        expiresAt: "2026-12-10T02:05:00Z",
      },
      {
        id: "st-2",
        directiveId: "dir-2",
        kind: "note",
        targetBatch: "BL-STEERING-V1",
        reason: "Check API compatibility",
        status: "delivered",
        issuedBy: "op@example.com",
        issuedAt: "2026-12-10T01:04:00Z",
        expiresAt: "2026-12-10T02:04:00Z",
      },
    ]);
    expect(merged.map((e) => e.id)).toEqual(["steering:st-1", "steering:st-2", "session:ev-1", "transition:tr-1"]);
    // Secret reason scrubbed to null while safe note preserved
    expect(merged[0]?.detail).toBeNull();
    expect(merged[1]?.detail).toBe("Check API compatibility");
  });

  it("gates SteeringPanel UI strictly on fv >= MIN_STEERING_AGENT_FEATURE_VERSION (11) and signingKeyReady", async () => {
    expect(MIN_STEERING_AGENT_FEATURE_VERSION).toBe(11);
    const { SteeringPanel, steeringIssuanceBlocker } = await import("../../app/harness/[id]/steering-panel");

    expect(steeringIssuanceBlocker({ signingKeyReady: false, deviceFeatureVersion: 11 })).toBe("signingKeyUnavailable");
    expect(steeringIssuanceBlocker({ signingKeyReady: true, deviceFeatureVersion: 10 })).toBe("agentUpgradeRequired");
    expect(steeringIssuanceBlocker({ signingKeyReady: true, deviceFeatureVersion: 11 })).toBeNull();

    const blockedHtml = renderToStaticMarkup(
      <SteeringPanel
        projectId="proj-1"
        currentBatch="BL-STEERING-V1"
        deviceFeatureVersion={10}
        signingKeyReady={true}
        directives={[]}
      />
    );
    expect(blockedHtml).toContain("v1.9.0");
    expect(blockedHtml).toContain("disabled");

    const allowedHtml = renderToStaticMarkup(
      <SteeringPanel
        projectId="proj-1"
        currentBatch="BL-STEERING-V1"
        deviceFeatureVersion={11}
        signingKeyReady={true}
        directives={[
          {
            id: "row-1",
            directiveId: "dir-ui-1",
            kind: "pause",
            targetBatch: "BL-STEERING-V1",
            reason: "Review before release",
            status: "pending",
            issuedBy: "op@example.com",
            issuedAt: "2026-12-10T01:00:00Z",
            expiresAt: "2099-12-10T02:00:00Z",
            deliveredAt: null,
            revokedAt: null,
          },
        ]}
      />
    );
    expect(allowedHtml).toContain("Review before release");
    expect(allowedHtml).toContain("Revoke directive");
  });
});

// Keep imported createTranslator referenced cleanly
void createTranslator;
