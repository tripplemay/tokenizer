import agentReleasesManifest from "@/shared/agent-releases.json";
import {
  AGENT_RELEASES,
  LATEST_AGENT_RELEASE,
  getAgentReleasePin
} from "@/shared/agent-release-version";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, max-age=0"
};

export async function GET() {
  const latestPin = getAgentReleasePin(LATEST_AGENT_RELEASE);
  return Response.json(
    {
      schema_version: agentReleasesManifest.schema_version,
      latest: {
        version: LATEST_AGENT_RELEASE.version,
        tag: latestPin.tag,
        commit: latestPin.commit,
        released_on: LATEST_AGENT_RELEASE.released_on,
        agent_feature_version: LATEST_AGENT_RELEASE.agent_feature_version,
        highlights: LATEST_AGENT_RELEASE.highlights
      },
      releases: AGENT_RELEASES.map((release) => {
        const pin = getAgentReleasePin(release);
        return {
          ...release,
          tag: pin.tag,
          commit: pin.commit
        };
      })
    },
    { status: 200, headers: NO_STORE_HEADERS }
  );
}
