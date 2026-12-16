import type { OutputMode, RunResult } from "./runner";
import type { GreenlyConfig } from "./types";

export type RunChecksOptions = {
  /** Names of the checks to run, as on the command line (`"oxlint"`). All by default. */
  checks?: string[];
  /** Run `onFail` fixers of failed checks. */
  autoFix?: boolean;
  /** Warned checks also make `exitCode` 1. */
  strict?: boolean;
  /** Stop at the first failed check. */
  bail?: boolean;
  /** Overrides the config's `parallel`. */
  parallel?: boolean | number;
  /** What to print: nothing by default. `stream` and `compact` look like the CLI in a terminal and for AI agents. */
  output?: Extract<OutputMode, "silent" | "stream" | "compact">;
  /** Folder to run shell commands in. Function checks always use the process's own folder. */
  cwd?: string;
  /** Abort to stop the run. */
  signal?: AbortSignal;
};

/**
 * Run the checks of a config from code. Never prompts, exits the process or
 * saves logs, and resolves even when checks fail: look at `exitCode`.
 *
 * @throws when the config is invalid or `checks` names an unknown check.
 *
 * @example
 * ```ts
 * import { loadConfig, runChecks } from "greenly";
 *
 * const { exitCode, results } = await runChecks(await loadConfig());
 * ```
 */
export async function runChecks(config: GreenlyConfig, options: RunChecksOptions = {}): Promise<RunResult> {
  // Imported here because every greenly.config file imports this package just for defineConfig.
  const [{ runChecks: run }, { validateConfig }, { selectChecks }, { withSuggestion }, when] = await Promise.all([
    import("./runner"),
    import("./config"),
    import("./select"),
    import("./suggest"),
    import("./when"),
  ]);
  validateConfig(config);
  const { checks: names = [], output = "silent", ...rest } = options;
  const { selected, unknown } = selectChecks(config.checks, names);
  if (unknown.length > 0) {
    const known = config.checks.map((c) => c.name);
    throw new Error(`Unknown check: ${unknown.map((n) => withSuggestion(n, known)).join(", ")}`);
  }
  const { active, skipped } =
    names.length > 0
      ? { active: selected, skipped: [] }
      : when.splitByWhen(selected, when.detectEnvironment(process.env));
  return run(
    { ...config, checks: active },
    { ...rest, output, interactive: false, skipped: skipped.map((c) => c.name) },
  );
}

/** Find, load and validate the nearest `greenly.config.*`, starting at `cwd`. */
export async function loadConfig(cwd: string = process.cwd()): Promise<GreenlyConfig> {
  const { loadGreenlyConfig } = await import("./config");
  return (await loadGreenlyConfig(cwd)).config;
}
