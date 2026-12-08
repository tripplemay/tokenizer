import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { OwnedHarnessProjectDetail } from "@/server/harness-detail";
import { formatDateTimeSeconds } from "@/shared/format";

(globalThis as Record<string, unknown>).React = React;
const { HistoryView } = await import("../../app/harness/[id]/views");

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

function projectWithArchives(batchArchives: unknown[]): OwnedHarnessProjectDetail {
  return {
    id: "hp-1",
    name: "tokenizer",
    repoKey: "github.com/acme/tokenizer",
    project: { id: "p-1", name: "tokenizer", repoKey: "github.com/acme/tokenizer" },
    batchArchives
  } as unknown as OwnedHarnessProjectDetail;
}

describe("BL-PERF-ANALYTICS F003 HistoryView smoke render", () => {
  it("renders empty placeholder and analytics CTA when batchArchives is empty", async () => {
    const markup = renderToStaticMarkup(
      createElement("div", null, await HistoryView({ project: projectWithArchives([]), timezone: "UTC" }))
    );
    expect(markup).toContain("No archived batches yet");
    expect(markup).toContain("/harness/analytics");
  });

  it("renders done, reworked, evaluator-only, and superseded rows using consistent calibers", async () => {
    const rows = [
      {
        id: "a1",
        batch: "BL-FIRST",
        status: "done",
        fixRounds: 0,
        completedCount: 3,
        totalCount: 3,
        headSha: null,
        signoff: "docs/signoff.md",
        dashboardUrl: "https://dash.example.test",
        features: [{ id: "F001", executor: "generator", status: "completed", title: "f1" }],
        firstPass: true,
        archivedReason: "done",
        doneAt: new Date("2026-12-08T10:00:00.000Z"),
        reportedAt: new Date("2026-12-08T10:00:00.000Z")
      },
      {
        id: "a2",
        batch: "BL-REWORK",
        status: "done",
        fixRounds: 2,
        completedCount: 4,
        totalCount: 4,
        headSha: null,
        signoff: null,
        dashboardUrl: "javascript:alert(1)",
        features: [{ id: "F001", executor: "generator", status: "completed", title: "f1" }],
        firstPass: false,
        archivedReason: "done",
        doneAt: new Date("2026-12-07T10:00:00.000Z"),
        reportedAt: new Date("2026-12-07T10:00:00.000Z")
      },
      {
        id: "a3",
        batch: "BL-PROBE",
        status: "done",
        fixRounds: 0,
        completedCount: 1,
        totalCount: 1,
        headSha: null,
        signoff: "docs/probe.md",
        dashboardUrl: null,
        features: [{ id: "F001", executor: "evaluator", status: "completed", title: "probe" }],
        firstPass: true,
        archivedReason: "done",
        doneAt: new Date("2026-12-06T10:00:00.000Z"),
        reportedAt: new Date("2026-12-06T10:00:00.000Z")
      },
      {
        id: "a4",
        batch: "BL-SUP",
        status: "verifying",
        fixRounds: 1,
        completedCount: 2,
        totalCount: 4,
        headSha: null,
        signoff: null,
        dashboardUrl: null,
        features: [{ id: "F001", executor: "generator", status: "completed", title: "f1" }],
        firstPass: false,
        archivedReason: "superseded",
        doneAt: null,
        reportedAt: new Date("2026-12-05T10:00:00.000Z")
      }
    ];

    const markup = renderToStaticMarkup(
      createElement("div", null, await HistoryView({ project: projectWithArchives(rows), timezone: "UTC" }))
    );

    expect(markup).toContain("2 eligible completed batches: first-pass 50.0% · avg rework 1.00 (1 evaluator-only · 1 superseded)");
    expect(markup).toContain("First-pass");
    expect(markup).toContain("Reworked");
    expect(markup).toContain("Evaluator-only");
    expect(markup).toContain("Superseded");
    expect(markup).toContain("https://dash.example.test");
    expect(markup).not.toContain("javascript:alert");
    expect(markup).toContain(formatDateTimeSeconds("2026-12-08T10:00:00.000Z", "UTC"));
  });
});
