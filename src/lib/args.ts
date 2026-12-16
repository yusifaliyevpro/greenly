import type { OutputMode } from "./runner";

export type ParsedArgs = {
  help: boolean;
  version: boolean;
  /** `-y` / `--yes` / `--fix` was passed (and not overridden by `--no-fix`). */
  autoFix: boolean;
  /** `--no-fix` was passed. */
  noFix: boolean;
  /** `--strict` was passed: warned checks fail the run. */
  strict: boolean;
  /** `--bail`: stop at the first failed check. */
  bail: boolean;
  /** `--failed`: run the checks that failed, warned or did not run last time. */
  failed: boolean;
  /** `--json`: print only a JSON report. */
  json: boolean;
  /** `--verbose`: stream full output even in AI agent terminals. */
  verbose: boolean;
  /** `--list`: print the checks without running them. */
  list: boolean;
  /** `--parallel`, `--parallel=<n>` or `--no-parallel`. Unset: up to the config. */
  parallel: boolean | number | undefined;
  /** Whether to print the usage box in AI agent terminals (`-nh` / `--no-hints` turns it off). */
  hints: boolean;
  /** Positional arguments: names of the checks to run (all when empty). */
  names: string[];
  /** Flags greenly does not recognize (typos like `--fxi`). */
  unknown: string[];
};

export const KNOWN_FLAGS: ReadonlySet<string> = new Set([
  "-h",
  "--help",
  "-v",
  "--version",
  "-y",
  "--yes",
  "--fix",
  "--no-fix",
  "--strict",
  "--bail",
  "--failed",
  "--json",
  "--verbose",
  "--list",
  "--parallel",
  "--no-parallel",
  "-nh",
  "--no-hints",
]);

export type RunMode = {
  /** Auto-run every fixer without prompting. */
  autoFix: boolean;
  /** Whether interactive prompts are allowed. */
  interactive: boolean;
  /** Warned checks fail the run (exit 1). */
  strict: boolean;
  /** Stop at the first failed check. */
  bail: boolean;
  parallel: boolean | number | undefined;
  output: OutputMode;
};

const PARALLEL_COUNT = /^--parallel=([1-9]\d*)$/;

/** `pnpm check -- --failed` passes the `--` on, so drop it. */
export function stripSeparator(argv: string[]): string[] {
  return argv.filter((arg) => arg !== "--");
}

/** Parse the raw CLI arguments into flags. `--no-fix` wins over `--yes`/`--fix`. */
export function parseArgs(argv: string[]): ParsedArgs {
  const has = (...flags: string[]) => argv.some((a) => flags.includes(a));
  const noFix = has("--no-fix");
  const count = argv.map((a) => PARALLEL_COUNT.exec(a)?.[1]).findLast((n) => n !== undefined);
  return {
    help: has("-h", "--help"),
    version: has("-v", "--version"),
    noFix,
    autoFix: !noFix && has("-y", "--yes", "--fix"),
    strict: has("--strict"),
    bail: has("--bail"),
    failed: has("--failed"),
    json: has("--json"),
    verbose: has("--verbose"),
    list: has("--list"),
    parallel: has("--no-parallel") ? false : count ? Number(count) : has("--parallel") ? true : undefined,
    hints: !has("-nh", "--no-hints"),
    names: argv.filter((a) => !a.startsWith("-")),
    unknown: argv.filter((a) => a.startsWith("-") && !KNOWN_FLAGS.has(a) && !PARALLEL_COUNT.test(a)),
  };
}

/**
 * Resolve how the run should behave from parsed flags, TTY state and whether an
 * AI agent runs greenly. Prompts are only allowed on a TTY without an agent
 * (an agent's terminal can be a TTY, but nobody answers), when neither `--yes`,
 * `--no-fix` nor `--json` is set. Agents get compact output unless `--verbose`.
 */
export function resolveMode(parsed: ParsedArgs, isTTY: boolean, agent = false): RunMode {
  const output: OutputMode = parsed.json ? "json" : agent && !parsed.verbose ? "compact" : "stream";
  return {
    autoFix: parsed.autoFix,
    interactive: !parsed.noFix && !parsed.autoFix && !parsed.json && isTTY && !agent,
    strict: parsed.strict,
    bail: parsed.bail,
    parallel: parsed.parallel,
    output,
  };
}

export type LogsArgs = {
  help: boolean;
  /** `--failed`: show the logs of failed, warned and not-run checks. */
  failed: boolean;
  /** `--json`: print the saved manifest. */
  json: boolean;
  names: string[];
  unknown: string[];
};

export const LOGS_FLAGS: ReadonlySet<string> = new Set(["-h", "--help", "--failed", "--json"]);

/** Parse the arguments after `greenly logs`. */
export function parseLogsArgs(argv: string[]): LogsArgs {
  const has = (...flags: string[]) => argv.some((a) => flags.includes(a));
  return {
    help: has("-h", "--help"),
    failed: has("--failed"),
    json: has("--json"),
    names: argv.filter((a) => !a.startsWith("-")),
    unknown: argv.filter((a) => a.startsWith("-") && !LOGS_FLAGS.has(a)),
  };
}

export type InitArgs = {
  help: boolean;
  /** `-y` / `--yes`: never ask, use the given answers or the defaults. */
  yes: boolean;
  /** `--force`: replace an existing config and package.json script. */
  force: boolean;
  /** `--agents`: add a greenly section to AGENTS.md. */
  agents: boolean;
  /** `--stop-hook`: add a Claude Code Stop hook. */
  stopHook: boolean;
  /** `--install` / `--no-install`. Unset: ask, or install with `--yes`. */
  install: boolean | undefined;
  name?: string;
  ext?: string;
  script?: string;
  /** `--checks typescript,oxlint`. */
  checks?: string[];
  unknown: string[];
  /** Flags that need a value and got none. */
  missing: string[];
};

const INIT_VALUES = ["--name", "--ext", "--script", "--checks"] as const;
export const INIT_FLAGS: ReadonlySet<string> = new Set([
  "-h",
  "--help",
  "-y",
  "--yes",
  "--force",
  "--agents",
  "--stop-hook",
  "--install",
  "--no-install",
  ...INIT_VALUES,
]);

/** Parse the arguments after `greenly init`. Values are given as `--ext ts` or `--ext=ts`. */
export function parseInitArgs(argv: string[]): InitArgs {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const unknown: string[] = [];
  const missing: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const equals = argv[i].indexOf("=");
    const flag = equals === -1 ? argv[i] : argv[i].slice(0, equals);
    const inline = equals === -1 ? undefined : argv[i].slice(equals + 1);
    if (INIT_VALUES.some((name) => name === flag)) {
      const next = argv[i + 1];
      const value = inline ?? (next !== undefined && !next.startsWith("-") ? argv[++i] : undefined);
      if (value) values.set(flag, value);
      else missing.push(flag);
    } else if (inline === undefined && INIT_FLAGS.has(flag)) flags.add(flag);
    else unknown.push(argv[i]);
  }
  const checks = values.get("--checks")?.split(",");
  return {
    help: flags.has("-h") || flags.has("--help"),
    yes: flags.has("-y") || flags.has("--yes"),
    force: flags.has("--force"),
    agents: flags.has("--agents"),
    stopHook: flags.has("--stop-hook"),
    install: flags.has("--no-install") ? false : flags.has("--install") ? true : undefined,
    name: values.get("--name"),
    ext: values.get("--ext")?.replace(/^\./, ""),
    script: values.get("--script"),
    checks: checks?.map((c) => c.trim()).filter(Boolean),
    unknown,
    missing,
  };
}
