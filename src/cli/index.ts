import { Command } from "commander";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { configPath, configure, credentialsPath, devicePath, ensureConfig, queuePath, readConfig, readDevice, statePath } from "./config";
import { collectEvents, enqueueQueueEvents } from "./collect";
import {
  checkpointSyncedBatchLocked,
  compactSyncedQueueLocked
} from "./queue-ack";
import { readQueue, syncEvents } from "./sync";
import { diagnoseOpenCode } from "@/parsers/opencode";
import { diagnoseKimiCode } from "@/parsers/kimicode";
import { diagnoseAntigravity } from "@/parsers/antigravity";
import { diagnoseGrokBuild } from "@/parsers/grok-build";
import { diagnoseCursor } from "@/parsers/cursor";
import { installCursorHook, recordCursorHookPayload, uninstallCursorHook } from "./cursor-hook";
import { enrollDevice } from "./enroll";
import { runAgent, runHeartbeat, runOnce } from "./agent";
import { runHarnessCommand } from "./harness-command";
import { installService, purgeInstallation, serviceStatus, uninstallService } from "./service";

const program = new Command();

program.name("tokenizer").description("Collect and analyze coding token usage").version("0.1.0");

program.command("init").description("Create ~/.tokenizer/config.json and device.json").option("--device-name <name>", "Human-readable device name").action((options: { deviceName?: string }) => {
  ensureConfig({ deviceName: options.deviceName });
  const device = readDevice();
  console.log(`Config ready: ${configPath}`);
  console.log(`Device ready: ${devicePath} (${device.name}, ${device.id})`);
});

program.command("configure")
  .description("Update local tokenizer configuration")
  .option("--server-url <url>", "Tokenizer server URL")
  .option("--project-root <path>", "Project root directory")
  .option("--live-session", "Enable opt-in structured Harness live session event reporting")
  .option("--no-live-session", "Disable opt-in structured Harness live session event reporting")
  .action((options: { serverUrl?: string; projectRoot?: string; liveSession?: boolean }) => {
    const config = configure({
      serverUrl: options.serverUrl,
      projectRoot: options.projectRoot,
      liveSession: options.liveSession
    });
    console.log(`Config updated: ${configPath}`);
    console.log(`Server: ${config.serverUrl}`);
    if (options.liveSession !== undefined) {
      console.log(`Live session: ${config.liveSession?.enabled === true ? "enabled" : "disabled"}`);
    }
  });

program.command("enroll").description("Enroll this device with a one-time enrollment token").requiredOption("--enroll-token <token>", "Enrollment token").option("--server-url <url>", "Tokenizer server URL").option("--device-name <name>", "Human-readable device name").option("--yes", "Use detected device name without prompting").action(async (options: { enrollToken: string; serverUrl?: string; deviceName?: string; yes?: boolean }) => {
  const { device } = await enrollDevice(options);
  console.log(`Enrolled device: ${device.name} (${device.id})`);
  console.log(`Credentials ready: ${credentialsPath}`);
});

program.command("harness")
  .description("Report harness orchestration state and relay signed gate decisions")
  .option("--list", "Only list discovered harness projects")
  .option("--modes", "Show local mode snapshots for discovered harness projects")
  .option("--status", "Read the latest local harness health snapshot without syncing")
  .option("--intents", "Show local rejected or retrying mode intent history without syncing")
  .option("--live", "Show local opt-in live session status and cursors without syncing")
  .option("--steering", "Show local signed steering directive status without syncing")
  .option("--json", "Run one sync and print only its health snapshot as JSON")
  .action((options) => runHarnessCommand(options));

program.command("collect").description("Collect local usage events into queue").action(() => {
  const config = readConfig();
  const { events, warnings } = collectEvents(config);
  const merged = enqueueQueueEvents(events);
  console.log(`Collected ${events.length} events; queue holds ${merged.length} unique events at ${queuePath}`);
  for (const warning of warnings) console.warn(`Warning: ${warning}`);
});

program.command("sync").description("Sync queued events to server").action(async () => {
  const config = readConfig();
  const events = readQueue();
  const syncedBatches: typeof events = [];
  const result = await syncEvents(config, events, {
    onBatchAcked: (batch, remaining) => checkpointSyncedBatchLocked(batch, remaining, syncedBatches)
  });
  compactSyncedQueueLocked(syncedBatches);
  console.log(`Synced ${result.received} events: inserted=${result.inserted}, duplicates=${result.duplicates}`);
});

program.command("run").description("Collect and sync in one step").action(async () => {
  const result = await runOnce();
  console.log(`Synced ${result.received} events: inserted=${result.inserted}, duplicates=${result.duplicates}`);
});

program.command("heartbeat").description("Send one device heartbeat").action(async () => {
  const result = await runHeartbeat();
  console.log(`Heartbeat ok: ${result.deviceId} ${result.lastSeenAt}`);
});

program.command("agent").description("Run the tokenizer background agent in the foreground").allowExcessArguments(false).option("--heartbeat-seconds <seconds>", "Heartbeat interval", "60").option("--sync-minutes <minutes>", "Collect/sync interval", "15").action(async (options: { heartbeatSeconds: string; syncMinutes: string }) => {
  await runAgent({ heartbeatSeconds: Number(options.heartbeatSeconds), syncMinutes: Number(options.syncMinutes) });
});

program.command("install-service").description("Install tokenizer agent service").option("--heartbeat-seconds <seconds>", "Heartbeat interval", "60").option("--sync-minutes <minutes>", "Collect/sync interval", "15").action((options: { heartbeatSeconds: string; syncMinutes: string }) => {
  console.log(installService({ heartbeatSeconds: Number(options.heartbeatSeconds), syncMinutes: Number(options.syncMinutes) }));
});

function formatCredentialsStatus(): string {
  if (!existsSync(credentialsPath)) return "missing";
  let prefix = "unknown";
  let mtime = "unknown";
  try {
    const raw = JSON.parse(readFileSync(credentialsPath, "utf8")) as { deviceToken?: unknown };
    if (typeof raw?.deviceToken === "string" && raw.deviceToken.trim()) {
      const trimmed = raw.deviceToken.trim();
      prefix = `${trimmed.slice(0, Math.min(12, trimmed.length))}...`;
    }
  } catch {
    prefix = "unreadable";
  }
  try {
    mtime = statSync(credentialsPath).mtime.toISOString();
  } catch {
    mtime = "unknown";
  }
  return `${credentialsPath} (prefix=${prefix}, mtime=${mtime})`;
}

program
  .command("uninstall-service")
  .description("Uninstall tokenizer agent service")
  .option("--purge", "Also remove ~/.tokenizer data, install directory, and CLI symlink/PATH entry")
  .option("-y, --yes", "Confirm destructive --purge in non-interactive shells")
  .action(async (options: { purge?: boolean; yes?: boolean }) => {
    if (options.purge) {
      try {
        console.log(await purgeInstallation({ yes: options.yes }));
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
      return;
    }
    console.log(uninstallService());
  });

program.command("service-status").description("Show tokenizer service status").action(() => {
  console.log(serviceStatus());
});

program.command("status").description("Show local configuration and queue status").action(() => {
  console.log(`Config: ${existsSync(configPath) ? configPath : "missing"}`);
  console.log(`Device: ${existsSync(devicePath) ? `${devicePath} (${readDevice().name}, ${readDevice().id})` : "missing"}`);
  console.log(`Credentials: ${formatCredentialsStatus()}`);
  console.log(`Queue: ${existsSync(queuePath) ? `${queuePath} (${readQueue().length} events)` : "empty"}`);
  console.log(`State: ${existsSync(statePath) ? statePath : "missing"}`);
});

program.command("diagnose [source]").description("Diagnose parser source availability").action((source?: string) => {
  if (!source || source === "opencode") {
    const found = diagnoseOpenCode(homedir(), process.cwd());
    if (found.length === 0) console.log("No OpenCode log directories found.");
    else console.log(found.join("\n"));
  }
  if (!source || source === "kimicode") {
    const found = diagnoseKimiCode(homedir());
    if (found.length === 0) console.log("No Kimi Code session directories found.");
    else console.log(found.join("\n"));
  }
  if (!source || source === "antigravity") {
    const found = diagnoseAntigravity(homedir());
    if (found.length === 0) console.log("No Antigravity data directories found.");
    else console.log(found.join("\n"));
  }
  if (!source || source === "grok-build") {
    const found = diagnoseGrokBuild(homedir());
    if (found.length === 0) console.log("No Grok Build data directories found.");
    else console.log(found.join("\n"));
  }
  if (!source || source === "cursor") {
    const found = diagnoseCursor(homedir());
    if (found.length === 0) console.log("No Cursor data directories or hooks found.");
    else console.log(found.join("\n"));
  }
});

program
  .command("cursor-hook")
  .description("Ingest one Cursor stop/afterAgentResponse hook payload from stdin (tokens & metadata only)")
  .action(async () => {
    try {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      const maxBytes = 256 * 1024;
      for await (const chunk of process.stdin) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        if (totalBytes + buf.length > maxBytes) {
          return;
        }
        chunks.push(buf);
        totalBytes += buf.length;
      }
      recordCursorHookPayload(Buffer.concat(chunks).toString("utf8"));
    } catch {
      // Never block or fail a Cursor IDE/CLI turn hook.
    }
  });

program
  .command("install-cursor-hook")
  .description("Install Tokenizer stop hook into ~/.cursor/hooks.json")
  .option("--command <command>", "Override hook command written to hooks.json")
  .action((options: { command?: string }) => {
    const res = installCursorHook({ command: options.command });
    console.log(
      `${res.changed ? "Installed" : "Already installed"} Cursor stop hook in ${res.hooksPath} -> ${res.command}`
    );
  });

program
  .command("uninstall-cursor-hook")
  .description("Remove Tokenizer stop hook from ~/.cursor/hooks.json")
  .action(() => {
    const res = uninstallCursorHook();
    console.log(
      res.removed > 0
        ? `Removed ${res.removed} Tokenizer hook entr${res.removed === 1 ? "y" : "ies"} from ${res.hooksPath}`
        : `No Tokenizer hook entries found in ${res.hooksPath}`
    );
  });

program.parseAsync(process.argv).catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
