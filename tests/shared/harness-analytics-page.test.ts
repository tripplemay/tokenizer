import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildHarnessAnalyticsReport, type BatchCostSupplement } from "@/shared/harness-analytics";
import { formatDateTimeSeconds } from "@/shared/format";

(globalThis as Record<string, unknown>).React = React;
const { HarnessAnalyticsContent } = await import("../../app/harness/analytics/analytics-view");

vi.mock("next-intl/server", () => {
  const messages = JSON.parse(readFileSync(join(__dirname, "..", "..", "messages", "en.json"), "utf8")) as Record<
    string,
    unknown
  >;
  function resolve(root: unknown, path: string): unknown {
    return path.split(".").reduce<unknown>((node, part) => {
      if (node && typeof node === "object" && part in (node as Record<string, unknown>)) {
        return (node as Record<string, unknown>)[part];
      }
      return undefined;
    }, root);
  }
  function makeTranslator(namespace?: string) {
    const base = namespace ? resolve(messages, namespace) : messages;
    if (base === undefined) throw new Error(`missing namespace: ${namespace}`);
    const t = (key: string, values?: Record<string, unknown>): string => {
      const raw = resolve(base, key);
      if (typeof raw !== "string") throw new Error(`missing key: ${namespace ?? ""}.${key}`);
      return raw.replace(/\{(\w+)\}/g, (_match, name: string) => String(values?.[name]));
    };
    t.has = (key: string): boolean => typeof resolve(base, key) === "string";
    return t;
  }
  return { getTranslations: async (namespace?: string) => makeTranslator(namespace) };
});

function collectKeys(obj: unknown, prefix = ""): string[] {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [prefix];
  return Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) =>
    collectKeys(v, prefix ? `${prefix}.${k}` : k)
  );
}

describe("BL-PERF-ANALYTICS /harness/analytics page & i18n parity", () => {
  it("maintains exact key parity between messages/en.json and messages/zh-CN.json", () => {
    const en = JSON.parse(readFileSync(join(process.cwd(), "messages/en.json"), "utf8")) as { harness: Record<string, unknown> };
    const zh = JSON.parse(readFileSync(join(process.cwd(), "messages/zh-CN.json"), "utf8")) as { harness: Record<string, unknown> };

    expect(en.harness.analyticsLink).toBeTruthy();
    expect(zh.harness.analyticsLink).toBeTruthy();
    expect(collectKeys(en.harness).sort()).toEqual(collectKeys(zh.harness).sort());
  });

  it("renders KPIs, histogram, cost and duration columns when data is present", async () => {
    const costMap = new Map<string, BatchCostSupplement>([
      [
        "d1",
        {
          totalCostUsd: 6.0,
          totalComputeTokens: 12_000,
          reworkCostUsd: 0,
          hasUnpricedUsage: true,
          unpricedComputeTokens: 400
        }
      ]
    ]);
    const durationMap = new Map<string, number | null>([["d1", 75 * 60_000]]);
    const report = buildHarnessAnalyticsReport(
      [
        {
          id: "d1",
          harnessProjectId: "hp-1",
          projectName: "tokenizer",
          repoKey: "github.com/acme/tokenizer",
          linkedProjectId: "p-1",
          batch: "BL-1",
          status: "done",
          fixRounds: 0,
          completedCount: 4,
          totalCount: 4,
          headSha: "0123456789abcdef0123456789abcdef01234567",
          signoff: "docs/signoff.md",
          dashboardUrl: "https://dash.example.test",
          features: [{ id: "F001", executor: "generator", status: "completed", title: "f1" }],
          firstPass: true,
          archivedReason: "done",
          doneAt: "2026-12-08T10:00:00.000Z",
          reportedAt: "2026-12-08T10:00:00.000Z"
        },
        {
          id: "eval-1",
          harnessProjectId: "hp-1",
          projectName: "tokenizer",
          repoKey: "github.com/acme/tokenizer",
          linkedProjectId: "p-1",
          batch: "BL-PROBE",
          status: "done",
          fixRounds: 0,
          completedCount: 2,
          totalCount: 2,
          headSha: null,
          signoff: null,
          dashboardUrl: null,
          features: [{ id: "F001", executor: "evaluator", status: "completed", title: "probe" }],
          firstPass: true,
          archivedReason: "done",
          doneAt: "2026-12-07T10:00:00.000Z",
          reportedAt: "2026-12-07T10:00:00.000Z"
        },
        {
          id: "sup-1",
          harnessProjectId: "hp-1",
          projectName: "tokenizer",
          repoKey: "github.com/acme/tokenizer",
          linkedProjectId: "p-1",
          batch: "BL-OLD",
          status: "verifying",
          fixRounds: 2,
          completedCount: 1,
          totalCount: 3,
          headSha: null,
          signoff: null,
          dashboardUrl: null,
          features: [{ id: "F001", executor: "generator", status: "pending", title: "old" }],
          firstPass: false,
          archivedReason: "superseded",
          doneAt: null,
          reportedAt: "2026-12-06T10:00:00.000Z"
        }
      ],
      { costByArchiveId: costMap, durationByArchiveId: durationMap }
    );

    const html = renderToStaticMarkup(
      createElement("div", null, await HarnessAnalyticsContent({ report, timezone: "UTC" }))
    );

    expect(html).toContain("100.0%");
    expect(html).toContain("Evaluator-only");
    expect(html).toContain("Superseded");
    expect(html).toContain("Cost (per feature)");
    expect(html).toContain("Duration");
    expect(html).toContain("$6.00");
    expect(html).toContain("$1.50");
    expect(html).toContain("1h 15m");
    expect(html).toContain("400 compute tokens from unpriced models");
    expect(html).toContain(formatDateTimeSeconds("2026-12-08T10:00:00.000Z", "UTC"));
  });

  it("hides Cost and Duration columns when absent and renders empty copy cleanly", async () => {
    const noSupplements = buildHarnessAnalyticsReport([
      {
        id: "d1",
        harnessProjectId: "hp-1",
        projectName: "tokenizer",
        repoKey: "github.com/acme/tokenizer",
        linkedProjectId: null,
        batch: "BL-1",
        status: "done",
        fixRounds: 1,
        completedCount: 3,
        totalCount: 3,
        headSha: null,
        signoff: null,
        dashboardUrl: null,
        features: [{ id: "F001", executor: "generator", status: "completed", title: "f1" }],
        firstPass: false,
        archivedReason: "done",
        doneAt: "2026-12-08T10:00:00.000Z",
        reportedAt: "2026-12-08T10:00:00.000Z"
      }
    ]);
    const htmlNoCost = renderToStaticMarkup(
      createElement("div", null, await HarnessAnalyticsContent({ report: noSupplements, timezone: "UTC" }))
    );
    expect(htmlNoCost).not.toContain("Cost (per feature)");
    expect(htmlNoCost).not.toContain("<th>Duration</th>");

    const empty = buildHarnessAnalyticsReport([]);
    const htmlEmpty = renderToStaticMarkup(
      createElement("div", null, await HarnessAnalyticsContent({ report: empty, timezone: "UTC" }))
    );
    expect(htmlEmpty).toContain("No archived batches yet");
    expect(htmlEmpty).not.toContain("NaN");
  });
});
