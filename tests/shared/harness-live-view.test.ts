import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyLiveSessionState, LIVE_SESSION_ACTIVE_MS, mergeLiveTimeline } from "@/shared/harness-live";
import { formatDateTimeSeconds } from "@/shared/format";

const ROOT = resolve(__dirname, "..", "..");

function flattenKeys(obj: unknown, prefix = ""): string[] {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) out.push(...flattenKeys(v, p));
    else out.push(p);
  }
  return out.sort();
}

function makeTranslator(namespace: string) {
  const en = JSON.parse(readFileSync(resolve(ROOT, "messages/en.json"), "utf8"));
  const base = namespace.split(".").reduce<unknown>((n, part) => (n as Record<string, unknown>)?.[part], en);
  const t = (key: string, values?: Record<string, unknown>) => {
    const raw = key.split(".").reduce<unknown>((n, part) => (n as Record<string, unknown>)?.[part], base);
    if (typeof raw !== "string") throw new Error(`Missing key ${namespace}.${key}`);
    return raw.replace(/\{(\w+)\}/g, (_m, k) => String(values?.[k] ?? ""));
  };
  t.has = (key: string) =>
    typeof key.split(".").reduce<unknown>((n, part) => (n as Record<string, unknown>)?.[part], base) === "string";
  return t;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("BL-LIVE-SESSION F003: LiveView, 3-state badges & timeline merge", () => {
  it("classifies upgrade_required (<10), not_enabled (>=10 & null), live (<=3m), and idle (>3m)", () => {
    const now = Date.UTC(2026, 11, 9, 12, 0, 0);
    expect(classifyLiveSessionState({ agentFeatureVersion: 9, liveSessionAt: new Date(now), nowMs: now })).toBe(
      "upgrade_required"
    );
    expect(classifyLiveSessionState({ agentFeatureVersion: null, liveSessionAt: new Date(now), nowMs: now })).toBe(
      "upgrade_required"
    );
    expect(classifyLiveSessionState({ agentFeatureVersion: 10, liveSessionAt: null, nowMs: now })).toBe(
      "not_enabled"
    );
    expect(classifyLiveSessionState({ agentFeatureVersion: 10, liveSessionAt: new Date(now - LIVE_SESSION_ACTIVE_MS), nowMs: now })).toBe(
      "live"
    );
    expect(classifyLiveSessionState({ agentFeatureVersion: 10, liveSessionAt: new Date(now - LIVE_SESSION_ACTIVE_MS - 1), nowMs: now })).toBe(
      "idle"
    );
  });

  it("merges sessionEvents and transitions cleanly in descending occurredAt order", () => {
    const merged = mergeLiveTimeline(
      [
        {
          id: "s1",
          seq: BigInt(10),
          kind: "feature_status_change",
          batch: "b1",
          feature: "F001",
          fromValue: "pending",
          toValue: "completed",
          detail: "Live sync",
          occurredAt: new Date("2026-12-09T10:05:00.000Z")
        }
      ],
      [
        {
          id: "t1",
          fromStatus: "planning",
          toStatus: "building",
          fromBatch: "b1",
          toBatch: "b1",
          fixRounds: 0,
          headSha: "abc123def456",
          observedAt: new Date("2026-12-09T10:00:00.000Z")
        }
      ]
    );
    expect(merged.map((m) => [m.source, m.kind])).toEqual([
      ["session", "feature_status_change"],
      ["transition", "status_change"]
    ]);
  });

  it("keeps en.json and zh-CN.json 100% key-symmetric with live keys", () => {
    const en = JSON.parse(readFileSync(resolve(ROOT, "messages/en.json"), "utf8"));
    const zh = JSON.parse(readFileSync(resolve(ROOT, "messages/zh-CN.json"), "utf8"));
    expect(flattenKeys(en)).toEqual(flattenKeys(zh));
    expect(en.harness.detail.tabs.live).toBe("Live");
    expect(zh.harness.detail.tabs.live).toBe("实时");
  });

  it("renders all 4 states cleanly in LiveView SSR with timezone formatting", async () => {
    (globalThis as unknown as { React: typeof React }).React = React;
    vi.doMock("next-intl/server", () => ({
      getTranslations: async (ns: string) => makeTranslator(ns)
    }));

    const { LiveView } = await import("../../app/harness/[id]/views");
    const baseProject = {
      id: "hp-1",
      name: "tokenizer",
      repoKey: "github.com/acme/tokenizer",
      status: "building",
      batch: "BL-LIVE-SESSION",
      fixRounds: 0,
      completedCount: 1,
      totalCount: 5,
      headSha: null,
      signoff: null,
      dashboardUrl: null,
      autonomyStatus: null,
      lastHaltCondition: null,
      lastHaltDetail: null,
      features: [],
      modes: null,
      reportedAt: null,
      liveSessionAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      device: {
        id: "dev-1",
        name: "Mac",
        hostname: "mac",
        platform: "darwin",
        lastSeenAt: null,
        agentVersion: null,
        agentFeatureVersion: 9
      },
      project: null,
      gates: [],
      modeIntents: [],
      dispatchRuns: [],
      transitions: [],
      batchArchives: [],
      sessionEvents: []
    };

    const nowMs = Date.UTC(2026, 11, 9, 12, 0, 0);

    const htmlUpgrade = renderToStaticMarkup(
      await LiveView({ project: baseProject as never, timezone: "Asia/Shanghai", nowMs })
    );
    expect(htmlUpgrade).toContain("Agent upgrade required");

    const htmlNotEnabled = renderToStaticMarkup(
      await LiveView({
        project: { ...baseProject, device: { ...baseProject.device, agentFeatureVersion: 10 } } as never,
        timezone: "Asia/Shanghai",
        nowMs
      })
    );
    expect(htmlNotEnabled).toContain("Opt-in disabled");
    expect(htmlNotEnabled).toContain("tokenizer configure --live-session");

    const pulseAt = new Date(nowMs - 60_000);
    const htmlLive = renderToStaticMarkup(
      await LiveView({
        project: {
          ...baseProject,
          liveSessionAt: pulseAt,
          device: { ...baseProject.device, agentFeatureVersion: 10 },
          sessionEvents: [
            {
              id: "ev-1",
              seq: BigInt(100),
              kind: "feature_status_change",
              batch: "BL-LIVE-SESSION",
              feature: "F001",
              fromValue: "pending",
              toValue: "completed",
              detail: "Delivered live diff engine",
              occurredAt: pulseAt
            }
          ]
        } as never,
        timezone: "America/Los_Angeles",
        nowMs
      })
    );
    expect(htmlLive).toContain(">LIVE<");
    expect(htmlLive).toContain("Delivered live diff engine");
    expect(htmlLive).toContain(formatDateTimeSeconds(pulseAt, "America/Los_Angeles"));

    const htmlIdleEmpty = renderToStaticMarkup(
      await LiveView({
        project: {
          ...baseProject,
          liveSessionAt: new Date(nowMs - 10 * 60_000),
          device: { ...baseProject.device, agentFeatureVersion: 10 }
        } as never,
        timezone: "Asia/Shanghai",
        nowMs
      })
    );
    expect(htmlIdleEmpty).toContain(">Idle<");
    expect(htmlIdleEmpty).toContain("No recent live activity recorded yet");
  });
});
