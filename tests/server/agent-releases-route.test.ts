import { describe, expect, it } from "vitest";
import agentReleasesManifest from "@/shared/agent-releases.json";
import { LATEST_AGENT_RELEASE, getAgentReleasePin } from "@/shared/agent-release-version";
import { GET } from "../../app/api/agent/releases/route";

describe("GET /api/agent/releases", () => {
  it("returns 200 public JSON manifest with no-store cache headers and derived tag/commit metadata", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store, max-age=0");

    const body = (await res.json()) as {
      schema_version: number;
      latest: {
        version: string;
        tag: string;
        commit: string | null;
        released_on: string;
        agent_feature_version: number;
      };
      releases: Array<{ version: string; tag: string; commit: string | null }>;
    };

    const expectedPin = getAgentReleasePin(LATEST_AGENT_RELEASE);
    expect(body.schema_version).toBe(agentReleasesManifest.schema_version);
    expect(body.latest.version).toBe(LATEST_AGENT_RELEASE.version);
    expect(body.latest.tag).toBe(expectedPin.tag);
    expect(body.latest.commit).toBe(expectedPin.commit);
    expect(body.releases).toHaveLength(agentReleasesManifest.releases.length);
    expect(body.releases.at(-1)).toMatchObject({
      version: LATEST_AGENT_RELEASE.version,
      tag: expectedPin.tag,
      commit: expectedPin.commit
    });
  });
});
