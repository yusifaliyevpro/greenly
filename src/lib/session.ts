import { realpathSync } from "node:fs";
import { join } from "node:path";
import { RunLock } from "./lock";
import type { Holder } from "./lock";
import { CACHE_DIR, LogStore } from "./logs";
import { parentChecks } from "./nested";
import { runChecks } from "./runner";
import type { RunOptions, RunResult } from "./runner";
import { checkSlug } from "./select";
import type { GreenlyCheck, GreenlyConfig } from "./types";

export type SessionInput = {
  config: GreenlyConfig;
  /** The config's folder, where commands run. */
  configDir: string;
  /** Folder log paths are shown relative to. */
  displayBase: string;
  selected: GreenlyCheck[];
  /** A run of every check never overlaps with another run of the project. */
  full: boolean;
  onWait: (holder: Holder, waitingForCheck: boolean) => void;
  options: Omit<RunOptions, "logs" | "lock" | "project" | "cwd">;
};

/** The project's id for nested runs: its real path, however it was reached. */
function projectId(configDir: string): string {
  try {
    return realpathSync.native(configDir);
  } catch {
    return configDir;
  }
}

/** Selected checks that are already running above this greenly, so running them again would never end. */
export function recursiveChecks(configDir: string, selected: readonly GreenlyCheck[]): string[] {
  const parents = parentChecks(process.env, projectId(configDir));
  return selected.map((c) => checkSlug(c.name)).filter((slug) => parents.includes(slug));
}

/** Run checks while taking turns with other greenly runs, and save their output. */
export async function runSession(input: SessionInput): Promise<RunResult> {
  const { config, configDir, selected, full, onWait, options } = input;
  const project = projectId(configDir);
  const cacheDir = join(configDir, CACHE_DIR);
  const nested = parentChecks(process.env, project).length > 0;
  const lock = await RunLock.join(cacheDir, { full, onWait, nested });
  try {
    const logs = new LogStore(cacheDir, input.displayBase);
    logs.begin(config.checks, selected, full);
    return await runChecks({ ...config, checks: selected }, { ...options, cwd: configDir, project, logs, lock });
  } finally {
    lock.release();
  }
}
