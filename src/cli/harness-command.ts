import { readConfig, readState, type TokenizerConfig, type TokenizerState } from "./config";
import {
  discoverHarnessRepos,
  readHarnessModeIntentTrace,
  readHarnessSyncSnapshot,
  runHarnessSync,
  type HarnessRepo,
  type HarnessSyncResult
} from "./harness";
import {
  formatModeIntentTraceLine,
  type ModeIntentFailureTraceEntry
} from "./harness-mode-intent-trace";
import { formatHarnessModeLine } from "./harness-modes-print";
import { readLiveSessionCursors } from "./harness-live";
import { readLocalSteeringStatus } from "./harness-steering";
import type { HarnessSyncSnapshot } from "@/shared/harness-health";

export type HarnessCommandOptions = {
  list?: boolean;
  modes?: boolean;
  status?: boolean;
  intents?: boolean;
  live?: boolean;
  steering?: boolean;
  json?: boolean;
};

export type HarnessCommandDeps = {
  readConfig: () => TokenizerConfig;
  readState?: () => TokenizerState;
  discoverHarnessRepos: (config: TokenizerConfig) => HarnessRepo[];
  formatHarnessModeLine: (repo: HarnessRepo) => string;
  runHarnessSync: (config: TokenizerConfig) => Promise<HarnessSyncResult>;
  readHarnessSyncSnapshot: () => HarnessSyncSnapshot | null;
  readHarnessModeIntentTrace?: () => ModeIntentFailureTraceEntry[];
  write: (line: string) => void;
};

const DEFAULT_DEPS: HarnessCommandDeps = {
  readConfig,
  readState,
  discoverHarnessRepos,
  formatHarnessModeLine,
  runHarnessSync,
  readHarnessSyncSnapshot,
  readHarnessModeIntentTrace,
  write: (line) => console.log(line)
};

export async function runHarnessCommand(
  options: HarnessCommandOptions,
  deps: HarnessCommandDeps = DEFAULT_DEPS
): Promise<void> {
  if (options.live) {
    const cfg = deps.readConfig();
    const state = (deps.readState ?? readState)();
    const cursors = readLiveSessionCursors(state);
    const summary = {
      enabled: cfg.liveSession?.enabled === true,
      projects: cfg.liveSession?.projects ?? null,
      trackedRepos: Object.keys(cursors).sort()
    };
    if (options.json) {
      deps.write(JSON.stringify(summary));
      return;
    }
    deps.write(`Live session: ${summary.enabled ? "enabled" : "disabled"}`);
    if (summary.projects && summary.projects.length > 0) {
      deps.write(`  projects=${summary.projects.join(",")}`);
    }
    deps.write(`  trackedCursors=${summary.trackedRepos.length}`);
    return;
  }
  if (options.steering) {
    const config = deps.readConfig();
    const repos = deps.discoverHarnessRepos(config);
    const items = readLocalSteeringStatus(repos);
    if (options.json) {
      deps.write(JSON.stringify(items));
      return;
    }
    if (items.length === 0) {
      deps.write("No harness projects found under projectRoots (need both progress.json and harness-rules.md).");
      return;
    }
    for (const item of items) {
      if (item.error) {
        deps.write(`${item.name}  error=${item.error}`);
      } else if (!item.active || !item.directive) {
        deps.write(`${item.name}  steering=none`);
      } else {
        deps.write(
          `${item.name}  steering=${item.directive.kind}  id=${item.directive.directiveId}  expires=${item.directive.expiresAt}`
        );
      }
    }
    return;
  }
  if (options.intents) {
    const entries = (deps.readHarnessModeIntentTrace ?? readHarnessModeIntentTrace)();
    if (options.json) {
      deps.write(JSON.stringify(entries));
      return;
    }
    if (entries.length === 0) {
      deps.write("No rejected or retrying mode intents recorded.");
      return;
    }
    for (const entry of entries) deps.write(formatModeIntentTraceLine(entry));
    return;
  }
  if (options.status) {
    deps.write(JSON.stringify(deps.readHarnessSyncSnapshot()));
    return;
  }

  const config = deps.readConfig();
  const repos = deps.discoverHarnessRepos(config);
  if (options.modes) {
    if (repos.length === 0) {
      deps.write("No harness projects found under projectRoots (need both progress.json and harness-rules.md).");
      return;
    }
    for (const repo of repos) deps.write(deps.formatHarnessModeLine(repo));
    return;
  }
  if (options.list) {
    if (repos.length === 0) {
      deps.write("No harness projects found under projectRoots (need both progress.json and harness-rules.md).");
      return;
    }
    for (const repo of repos) deps.write(`${repo.name}  ${repo.repoKey}  ${repo.path}`);
    return;
  }

  if (!options.json) {
    if (repos.length === 0) {
      deps.write("No harness projects found under projectRoots (need both progress.json and harness-rules.md).");
      return;
    }
    for (const repo of repos) deps.write(`${repo.name}  ${repo.repoKey}  ${repo.path}`);
  }

  const result = await deps.runHarnessSync(config);
  if (options.json) {
    deps.write(JSON.stringify(result.snapshot));
    return;
  }

  deps.write(
    `Reported: ${result.reported}  Failed: ${result.failed}  Relayed: ${result.applied}  Mode intents: ${result.stagedIntents}`
  );
  if ((result.deliveredSteering ?? 0) > 0 || (result.revokedSteering ?? 0) > 0) {
    deps.write(`Steering: +${result.deliveredSteering ?? 0}/-${result.revokedSteering ?? 0}`);
  }
  for (const reason of result.skippedReports) deps.write(`  report skip ${reason}`);
  for (const reason of result.skippedAppliedAcks) deps.write(`  applied ACK skip ${reason}`);
  for (const reason of result.skipped) deps.write(`  relay skip  ${reason}`);
  for (const reason of result.skippedModeIntents) deps.write(`  mode skip   ${reason}`);
  for (const reason of result.skippedSteering ?? []) deps.write(`  steering skip ${reason}`);
  for (const issue of result.issues) {
    deps.write(
      `  issue ${issue.operation} project=${issue.project ?? "-"} code=${issue.code} retryable=${issue.retryable}`
    );
  }
}
