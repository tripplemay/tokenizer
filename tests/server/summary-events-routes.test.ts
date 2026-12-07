import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  getUserTimezone: vi.fn(),
  getSummary: vi.fn(),
  getProjectSummary: vi.fn(),
  getDailySummary: vi.fn(),
  getBreakdown: vi.fn(),
  getDeviceSummary: vi.fn(),
  prisma: {
    usageEvent: { findMany: vi.fn() }
  }
}));

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/server/timezone", () => ({ getUserTimezone: mocks.getUserTimezone }));
vi.mock("@/server/summaries", () => ({
  getSummary: mocks.getSummary,
  getProjectSummary: mocks.getProjectSummary,
  getDailySummary: mocks.getDailySummary,
  getBreakdown: mocks.getBreakdown,
  getDeviceSummary: mocks.getDeviceSummary
}));
vi.mock("@/server/db", () => ({ prisma: mocks.prisma }));

import { GET as getSummaryApi } from "../../app/api/summary/route";
import { GET as getSummaryDailyApi } from "../../app/api/summary/daily/route";
import { GET as getEventsApi } from "../../app/api/events/route";

describe("B-04 summary routes propagate user timezone & B-21 /api/events take clamping", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue({ user: { id: "user-1", role: "user" } });
    mocks.getUserTimezone.mockResolvedValue("America/Los_Angeles");
    mocks.getSummary.mockResolvedValue({});
    mocks.getProjectSummary.mockResolvedValue([]);
    mocks.getDailySummary.mockResolvedValue([]);
    mocks.getBreakdown.mockResolvedValue([]);
    mocks.getDeviceSummary.mockResolvedValue([]);
    mocks.prisma.usageEvent.findMany.mockResolvedValue([]);
  });

  it("GET /api/summary passes getUserTimezone(userId) into getDailySummary", async () => {
    const res = await getSummaryApi();
    expect(res.status).toBe(200);
    expect(mocks.getUserTimezone).toHaveBeenCalledWith("user-1");
    expect(mocks.getDailySummary).toHaveBeenCalledWith("user-1", "all", "America/Los_Angeles");
  });

  it("GET /api/summary/daily passes getUserTimezone(userId) into getDailySummary with range", async () => {
    const res = await getSummaryDailyApi(new NextRequest("http://localhost/api/summary/daily?range=30d"));
    expect(res.status).toBe(200);
    expect(mocks.getUserTimezone).toHaveBeenCalledWith("user-1");
    expect(mocks.getDailySummary).toHaveBeenCalledWith("user-1", "30d", "America/Los_Angeles");
  });

  it.each([
    [null, 100],
    ["", 100],
    ["   ", 100],
    ["abc", 100],
    ["NaN", 100],
    ["Infinity", 100],
    ["-500000", 100],
    ["-2", 100],
    ["0", 100],
    ["0.5", 100],
    ["25", 25],
    ["25.9", 25],
    ["999999", 500]
  ])("GET /api/events clamps take=%s to %i", async (rawTake, expectedTake) => {
    const url = rawTake === null ? "http://localhost/api/events" : `http://localhost/api/events?take=${encodeURIComponent(rawTake)}`;
    const res = await getEventsApi(new NextRequest(url));
    expect(res.status).toBe(200);
    expect(mocks.prisma.usageEvent.findMany).toHaveBeenCalledWith({
      where: { userId: "user-1" },
      take: expectedTake,
      orderBy: { occurredAt: "desc" },
      include: { project: true }
    });
  });
});
