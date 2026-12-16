import { dirname, join } from "node:path";
import { invocation } from "./agent";
import { findConfigFile, loadGreenlyConfig } from "./config";
import { fingerprint, takeSnapshot } from "./git";
import { CACHE_DIR, readManifest } from "./logs";
import type { LogEntry } from "./logs";
import { checkSlug } from "./select";
import { recursiveChecks, runSession } from "./session";
import { logBody, readLog } from "./show-logs";
import type { GreenlyCheck } from "./types";
import { detectLockfiles } from "./utils";
import { detectEnvironment, splitByWhen } from "./when";

/** Output lines of each failing check that the agent gets right away. */
const REASON_LINES = 20;

/** What Claude Code sends to a Stop hook (the fields used here). */
export type StopHookInput = { cwd?: string; stop_hook_active?: boolean };

/** Claude Code's Stop hook response. `undefined`: let the agent stop. */
export type StopHookOutput = { decision: "block"; reason: string } | { systemMessage: string };

async function readStdin(): Promise<StopHookInput> {
  if (process.stdin.isTTY) return {};
  let text = "";
  for await (const chunk of process.stdin) text += String(chunk);
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null) return {};
    const cwd: unknown = Reflect.get(parsed, "cwd");
    return {
      ...(typeof cwd === "string" ? { cwd } : {}),
      stop_hook_active: Reflect.get(parsed, "stop_hook_active") === true,
    };
  } catch {
    return {};
  }
}

/** The message that sends the agent back to work. */
export function blockReason(failed: LogEntry[], dir: string, command: string): string {
  const parts = failed.map((entry) => {
    const lines = (logBody(readLog(dir, entry) ?? "") || "(no output)").split("\n");
    const hidden = lines.length - REASON_LINES;
    const note = hidden > 0 ? `[${hidden} earlier lines in ${join(dir, entry.file).replaceAll("\\", "/")}]\n` : "";
    return `${entry.name} ($ ${entry.command}):\n${note}${lines.slice(-REASON_LINES).join("\n")}`;
  });
  const names = failed.map((e) => e.slug).join(" ");
  return (
    `greenly: ${failed.length} check${failed.length === 1 ? "" : "s"} failing: ${failed.map((e) => e.name).join(", ")}.\n\n` +
    `${parts.join("\n\n")}\n\nFix the failures, then verify with: ${command} ${names}`
  );
}

/**
 * Decide whether an agent may stop. Checks that already have a result for
 * exactly these files are not run again, so turns without edits cost nothing.
 */
export async function stopHook(input: StopHookInput): Promise<StopHookOutput | undefined> {
  const start = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
  if (!findConfigFile(start)) return undefined;
  const { config, configFile } = await loadGreenlyConfig(start);
  const configDir = dirname(configFile);
  process.chdir(configDir);
  const cacheDir = join(configDir, CACHE_DIR);
  const { active } = splitByWhen(config.checks, { ...detectEnvironment(process.env), agent: true, local: false });

  const files = fingerprint(await takeSnapshot(configDir));
  const known = new Map((readManifest(cacheDir)?.checks ?? []).map((e) => [e.slug, e]));
  const hasResult = (check: GreenlyCheck) => {
    const entry = known.get(checkSlug(check.name));
    return files !== undefined && entry?.files === files && entry.status !== "not-run";
  };
  const stale = active.filter((check) => !hasResult(check));
  if (stale.length > 0 && recursiveChecks(configDir, stale).length === 0) {
    await runSession({
      config,
      configDir,
      displayBase: configDir,
      selected: stale,
      full: stale.length === config.checks.length,
      onWait: () => {},
      options: { interactive: false, output: "silent" },
    });
  }

  const slugs = new Set(active.map((c) => checkSlug(c.name)));
  const failed = (readManifest(cacheDir)?.checks ?? []).filter((e) => slugs.has(e.slug) && e.status === "failed");
  if (failed.length === 0) return undefined;
  // Sent back already and nothing changed since: blocking again would only loop.
  if (input.stop_hook_active && (files === undefined || stale.length === 0)) {
    return { systemMessage: `greenly: still failing: ${failed.map((e) => e.name).join(", ")}` };
  }
  return { decision: "block", reason: blockReason(failed, cacheDir, invocation({}, detectLockfiles(configDir))) };
}

/** `greenly stop-hook`: read the hook's input from stdin, answer on stdout. */
export async function runStopHook(): Promise<void> {
  const output = await stopHook(await readStdin());
  if (output) console.log(JSON.stringify(output));
}
