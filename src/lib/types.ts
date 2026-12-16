/**
 * Context passed to an `onFail` function when a check fails.
 */
export type OnFailContext = {
  /** The check that failed. */
  check: GreenlyCheck;
  /** The error thrown while running the check's command. */
  error: unknown;
};

/**
 * A function run to fix a failing check. Invoked after the user confirms
 * (or automatically with `--yes`/`--fix`). Throw to signal the fix failed.
 * The check runs again afterwards to verify the fix.
 */
export type OnFailFn = (ctx: OnFailContext) => void | Promise<void>;

/** Context passed to a function `command`. */
export type CheckContext = {
  /** Print a line. It is also saved in the check's log (and so is `console.log`). */
  log: (...args: unknown[]) => void;
  /** Print a line and report the check as having warnings. */
  warn: (...args: unknown[]) => void;
  /** Aborted when the check times out or the run is stopped. Pass it to `fetch` and the like. */
  signal: AbortSignal;
};

/**
 * A function run in-process as a check, instead of a shell command. May be
 * async. Throw (or reject) to mark the check as failed; return to pass. On
 * failure only the error's `message` (and `cause`) is shown, not a stack trace.
 */
export type CommandFn = (ctx: CheckContext) => void | Promise<void>;

/** `local`: your own terminal. `ci`: the `CI` env var is set. `agent`: an AI agent's terminal. */
export type CheckEnvironment = "local" | "ci" | "agent";

/** Where greenly is running. `ci` and `agent` can both be true; `local` means neither is. */
export type EnvironmentInfo = Record<CheckEnvironment, boolean>;

/**
 * A single check to run, in order.
 */
export type GreenlyCheck = {
  /** Label shown while running and in the final summary, e.g. "TypeScript". Must be unique. */
  name: string;
  /**
   * The check to run: a shell command string (e.g. `"pnpm tsc --noEmit"`), or
   * a function run in-process instead. A function may be async, and must throw
   * (or reject) to fail the check.
   */
  command: string | CommandFn;
  /**
   * Command string, or a function, run to fix the check when it fails.
   * The user is asked Yes/No first (skipped with `--yes`/`--fix`, or when
   * running non-interactively). A string is executed as a shell command.
   * The check then runs again, and is only reported as fixed when it passes.
   */
  onFail?: string | OnFailFn;
  /**
   * When `true`, a failure warns but does not fail the overall run
   * (no non-zero exit code).
   */
  optional?: boolean;
  /**
   * When `true`, a passing command is never reported as having warnings, even
   * if its output contains warning markers (e.g. `Found 2 warnings`).
   */
  ignoreWarnings?: boolean;
  /** Stop the check and fail it after this many milliseconds, e.g. `120_000`. No limit by default. */
  timeout?: number;
  /**
   * Where the check runs: one environment, several (`["ci", "agent"]`), or a
   * function. Runs everywhere by default. Naming the check on the command line
   * always runs it.
   */
  when?: CheckEnvironment | CheckEnvironment[] | ((env: EnvironmentInfo) => boolean);
  /**
   * `true`: run this check at the same time as its neighbors that also have
   * `true`, without turning parallel on for the others. `false`: run it alone,
   * after the checks before it and before the ones after it, also in a parallel run.
   */
  parallel?: boolean;
};

/**
 * Greenly configuration. Author it with {@link defineConfig} in a
 * `greenly.config.{ts,js,mts,mjs,cts,cjs,json}` file.
 */
export type GreenlyConfig = {
  /** Project name shown in the banner. Defaults to the package name / cwd. */
  name?: string;
  /**
   * Run checks at the same time: `true` (up to 4 at once), or the maximum
   * number. Off by default, except for checks with their own `parallel: true`.
   * `--parallel` and `--no-parallel` override it.
   */
  parallel?: boolean | number;
  /** Ordered list of checks to run. */
  checks: GreenlyCheck[];
};
