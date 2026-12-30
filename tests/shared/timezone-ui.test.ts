import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TimezoneProvider } from "@/components/timezone-context";
import { formatDateTime, formatDateTimeSeconds } from "@/shared/format";
import { buildModeIntentRequest } from "@/shared/harness-detail";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() })
}));

vi.mock("next-intl", async () => {
  const actual = await vi.importActual<typeof import("next-intl")>("next-intl");
  return {
    ...actual,
    useTranslations: () => (key: string, values?: Record<string, string | number>) => {
      if (key === "footer.copyright") return `© ${values?.year ?? ""}`;
      if (key === "expiresAt") return `Expires: ${values?.value ?? ""}`;
      return key;
    }
  };
});

describe("display timezone formatting & UI contracts", () => {
  it("formats midnight using h23 (00:xx, never 24:xx)", () => {
    expect(formatDateTime("2026-08-10T16:05:00Z", "Asia/Shanghai")).toBe("2026-08-11 00:05");
    expect(formatDateTimeSeconds("2026-08-10T16:05:09Z", "Asia/Shanghai")).toBe("2026-08-11 00:05:09");
    expect(formatDateTime("2026-08-10T16:05:00Z", "Asia/Calcutta")).toBe("2026-08-10 21:35");
  });

  it("interprets datetime-local draft values in the supplied display timezone", () => {
    const now = new Date("2026-06-10T00:00:00Z");
    const req = buildModeIntentRequest(
      "proj-1",
      {
        profile: "fast",
        plannerTool: "",
        plannerInvocation: "",
        generatorTool: "",
        generatorInvocation: "",
        evaluatorTool: "",
        evaluatorInvocation: "",
        intentExpiresAt: "2026-06-10T10:00",
        autonomyEnabled: false,
        autonomyExpiresAt: "",
        maxTokens: "1000",
        maxCostUsd: "10",
        maxWakes: "5",
        maxFixRounds: "1",
        autoCross: [],
        notifyOn: []
      },
      [],
      now,
      { timezone: "Asia/Shanghai" }
    );
    expect(req.intentExpiresAt).toBe("2026-06-10T02:00:00.000Z");
  });

  it("renders TimezoneSwitcher, Footer, and SteeringPanel with TimezoneProvider", async () => {
    const { TimezoneSwitcher } = await import("@/components/timezone-switcher");
    const { default: Footer } = await import("@/components/footer/Footer");
    const { SteeringPanel } = await import("../../app/harness/[id]/steering-panel");

    const switcherHtml = renderToStaticMarkup(
      createElement(
        TimezoneProvider,
        { initialTimezone: "Asia/Tokyo", initialMode: "manual", children: createElement(TimezoneSwitcher) }
      )
    );
    expect(switcherHtml).toContain("UTC+09:00");

    const footerHtml = renderToStaticMarkup(
      createElement(
        TimezoneProvider,
        { initialTimezone: "UTC", initialMode: "auto", children: createElement(Footer) }
      )
    );
    expect(footerHtml).toContain("© ");

    const steeringHtml = renderToStaticMarkup(
      createElement(
        TimezoneProvider,
        {
          initialTimezone: "America/New_York",
          initialMode: "manual",
          children: createElement(SteeringPanel, {
            projectId: "proj-1",
            currentBatch: "BL-1",
            deviceFeatureVersion: 11,
            signingKeyReady: true,
            directives: [
              {
                id: "r1",
                directiveId: "d1",
                kind: "pause",
                targetBatch: "BL-1",
                reason: "Hold",
                status: "pending",
                issuedBy: "op@example.com",
                issuedAt: "2026-07-10T12:00:00Z",
                expiresAt: "2099-07-10T12:00:00Z",
                deliveredAt: null,
                revokedAt: null
              }
            ]
          })
        }
      )
    );
    // 2099-07-10 12:00 UTC in America/New_York (EDT, UTC-4) == 2099-07-10 08:00:00
    expect(steeringHtml).toContain("Expires: 2099-07-10 08:00:00");
  });
});
