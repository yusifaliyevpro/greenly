import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { colors } from "./colors";
import { formatThrown, runCaptured, runFunction, runShell } from "./exec";
import type { CommandResult } from "./exec";
import { changedFiles, fingerprint, takeSnapshot } from "./git";
import { GROUP_END, failureAnnotation, groupStart } from "./github";
import { canRedraw, setLiveLines } from "./live";
import type { RunLock } from "./lock";
import { commandText, countLines, lineCount } from "./logs";
import type { LogStore, RunDiff } from "./logs";
import { nestedEnv } from "./nested";
import { checkSlug } from "./select";
import type { GreenlyCheck, GreenlyConfig } from "./types";
import { hasWarnings } from "./warnings";

/**
 * `stream`: live output (normal terminals, CI). `compact`: short lines and the
 * tail of failing output (AI agents). `json`: only a JSON report. `silent`: nothing.
 */
export type OutputMode = "stream" | "compact" | "json" | "silent";

export type RunOptions = {
  /** Auto-run every `onFail` fixer without prompting (e.g. `--yes`/`--fix`). */
  autoFix?: boolean;
  /** Whether interactive prompts are allowed. When `false`, never prompt or fix. */
  interactive?: boolean;
  /** Warned checks fail the run (exit 1), e.g. `--strict`. */
  strict?: boolean;
  /** Stop at the first failed check (`--bail`); the rest are reported as not run. */
  bail?: boolean;
  /** Overrides the config's `parallel`. */
  parallel?: boolean | number;
  output?: OutputMode;
  /** Print GitHub Actions log groups (`stream` only) and an annotation per failed check. */
  github?: boolean;
  /** Where commands run. Defaults to the current folder. */
  cwd?: string;
  /** Stops the run: running checks are ended and the rest are reported as not run. */
  signal?: AbortSignal;
  /** Names of checks left out by their `when`, for the summary. */
  skipped?: string[];
  /** Command that runs greenly, for the rerun commands in the report. */
  invocation?: string;
  /** Identifies the project to a greenly started by one of the checks. */
  project?: string;
  /** Where each check's output is saved. Unset: nothing is saved. */
  logs?: LogStore;
  /** Lets runs that share checks take turns on them. Unset: never waits. */
  lock?: Pick<RunLock, "claim" | "started" | "done">;
};

/** `warned`: not clean, but not blocking (see `WarnReason`). `not-run`: the run stopped before it finished. */
export type CheckStatus = "passed" | "fixed" | "failed" | "warned" | "not-run";

/** `warnings`: the command passed but printed warnings. `optional`: an optional check failed. */
export type WarnReason = "warnings" | "optional";

export type CheckResult = {
  name: string;
  /** Name of the check on the command line. */
  slug: string;
  status: CheckStatus;
  reason?: WarnReason;
  /** The shell command, or `name()` for a function. */
  command: string;
  /** Whether the check has an `onFail` fixer. */
  fixable: boolean;
  /** The fixer's shell command. Unset when it is a function. */
  fix?: string;
  durationMs?: number;
  /** Output lines saved for the check. */
  lines?: number;
  timedOut?: boolean;
  /** Files that changed while the fixer ran (git projects only). */
  changedFiles?: string[];
  /** The check had already passed on exactly these files. */
  alreadyPassed?: boolean;
  /** The last lines of a failed or warned check's output. */
  output?: string;
  /** Saved log file. */
  log?: string;
  /** Command that runs only this check again. */
  rerun?: string;
};

export type RunResult = {
  name: string;
  results: CheckResult[];
  /** Number of checks that passed, fixed ones included. */
  passed: number;
  /** Number of non-optional checks that ended up failing. */
  failed: number;
  /** Number of warned checks (warnings, or a failed optional check). */
  warned: number;
  /** Number of checks that didn't run because the run stopped early. */
  notRun: number;
  /** Names of checks left out by their `when`. */
  skipped: string[];
  /** Compared with each check's last result. Unset when there is nothing to tell. */
  sinceLastRun?: RunDiff;
  /** Exit code: 1 when any non-optional check failed, the run was stopped (or, with `strict`, any check warned), else 0. */
  exitCode: number;
};

/** Minimum banner width, and the padding kept on each side of the centered name. */
const MIN_WIDTH = 60;
const SIDE_PADDING = 3;
/** Output lines shown for a failing or warned check in compact mode. */
export const TAIL_LINES = 40;
/** Checks run at once with `parallel: true`, so a small machine isn't overloaded. */
const DEFAULT_PARALLEL = 4;
/** Files changed by a fixer that are listed in the terminal. The JSON report has all of them. */
const MAX_LISTED_FILES = 20;

/** Rule width: the default, but widened so a long name always fits with padding. */
function bannerWidth(name: string): number {
  const base = Math.min(process.stdout.columns ?? MIN_WIDTH, MIN_WIDTH);
  return Math.max(base, name.length + SIDE_PADDING * 2);
}

/** Center `text` within `width`, padding both sides with spaces. */
function center(text: string, width: number): string {
  const total = Math.max(0, width - text.length);
  const left = Math.floor(total / 2);
  return " ".repeat(left) + text + " ".repeat(total - left);
}

/** Short duration, e.g. "0.8s" or "2m 5s". */
export function formatDuration(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** Most checks to run at once. */
export function resolveParallel(value: boolean | number | undefined): number {
  if (value === undefined || value === false) return 1;
  if (value === true) return Math.min(DEFAULT_PARALLEL, availableParallelism());
  return Math.max(1, Math.floor(value));
}

/** Checks that run together, at the same time or one by one. */
export type CheckGroup = { checks: GreenlyCheck[]; parallel: boolean };

/**
 * How to run the checks of a config: groups that run one after another, and the
 * most checks to run at once in a parallel one. `override` is `--parallel[=n]` or
 * `--no-parallel`. With parallel on, every check takes part except those with
 * `parallel: false`; otherwise only neighbors with `parallel: true` do.
 */
export function planGroups(
  config: GreenlyConfig,
  override?: boolean | number,
): { groups: CheckGroup[]; limit: number } {
  const setting = override ?? config.parallel;
  const on = setting !== undefined && setting !== false;
  const marked = override !== false && config.checks.some((c) => c.parallel === true);
  const limit = resolveParallel(on ? setting : marked);
  const groups: CheckGroup[] = [];
  for (const check of config.checks) {
    const parallel = limit > 1 && (on ? check.parallel !== false : check.parallel === true);
    const last = groups.at(-1);
    if (last?.parallel === parallel) last.checks.push(check);
    else groups.push({ checks: [check], parallel });
  }
  // A check without company runs the normal way, with live output.
  for (const group of groups) if (group.checks.length === 1) group.parallel = false;
  return { groups, limit };
}

/** How the check's command is shown under its name. */
function commandLine(command: GreenlyCheck["command"]): string {
  if (typeof command === "string") return `$ ${command}`;
  return command.name ? `→ ${command.name}()` : "→ (function)";
}

/** Extra label in the "Warned checks" list; plain warnings need none. */
const REASON_LABEL: Record<WarnReason, string> = { warnings: "", optional: " (optional, failed)" };

type Verdict = { status: "passed" | "failed" | "warned"; reason?: WarnReason };

/** Verdict for a check that ended up failing: warned when optional, else failed. */
function softFail(check: GreenlyCheck): Verdict {
  return check.optional ? { status: "warned", reason: "optional" } : { status: "failed" };
}

/** Whether a passing command reported warnings. */
function reportsWarnings(check: GreenlyCheck, run: CommandResult): boolean {
  if (check.ignoreWarnings) return false;
  return typeof check.command === "function" ? run.warned === true : hasWarnings(run.stdout) || hasWarnings(run.stderr);
}

/** Label describing the fixer, for prompts and logs. */
function fixLabel(check: GreenlyCheck): string {
  return typeof check.onFail === "string" ? `"${check.onFail}"` : "the fix function";
}

/** The fixer's command text, for the "$ ..." line shown before it runs. */
function fixCommand(check: GreenlyCheck): string {
  return typeof check.onFail === "string" ? check.onFail : "fix function";
}

/** The last `TAIL_LINES` lines of `output`, noting how many earlier lines are in the log file. */
export function outputTail(output: string, logPath?: string): string {
  const lines = output.replace(/\s+$/, "").split(/\r?\n/);
  if (lines.length === 1 && lines[0] === "") return "";
  if (lines.length <= TAIL_LINES) return lines.join("\n");
  const hidden = lines.length - TAIL_LINES;
  const where = logPath ? `in ${logPath}` : "not shown";
  return [colors.dim(`[${hidden} earlier lines ${where}]`), ...lines.slice(-TAIL_LINES)].join("\n");
}

function diffPart(slugs: string[], label: string): string {
  return slugs.length > 0 ? `${slugs.length} ${label} (${slugs.join(", ")})` : "";
}

/** "2 now passing (oxlint, tests), 1 still failing (build)", or "" when nothing failed before or now. */
export function diffText(diff: RunDiff): string {
  return [
    diffPart(diff.nowPassing, "now passing"),
    diffPart(diff.newlyFailing, "newly failing"),
    diffPart(diff.stillFailing, "still failing"),
  ]
    .filter(Boolean)
    .join(", ");
}

function showTail(text: string, path?: string): void {
  const tail = outputTail(text, path);
  if (tail) console.log(tail);
}

function showStderr(text: string): void {
  if (text) process.stderr.write(text.endsWith("\n") ? text : `${text}\n`);
}

/** A finished attempt at a check's command. */
type Attempt = { run: CommandResult; durationMs: number };

/**
 * Run the checks in order, or several at once with `parallel`. A check that
 * another greenly run is running right now is moved behind the free ones.
 * Output depends on `output` (see `OutputMode`), fixable checks prompt (via
 * clack) before their fixer runs, and each check's output is saved to `logs`.
 */
export async function runChecks(config: GreenlyConfig, options: RunOptions = {}): Promise<RunResult> {
  const { autoFix = false, interactive = true, strict = false, bail = false, output = "stream", logs, lock } = options;
  const { skipped = [], invocation = "greenly", github = false } = options;
  const cwd = resolve(options.cwd ?? process.cwd());
  const { groups, limit } = planGroups(config, options.parallel);
  /** Whether the current group runs its checks at the same time. */
  let parallel = false;
  const stream = output === "stream";
  const compact = output === "compact";
  const visible = stream || compact;
  const print = (text = "") => {
    if (visible) console.log(text);
  };

  const name = config.name ?? "greenly";
  const width = bannerWidth(name);
  const rule = (char: string) => char.repeat(width);
  const separator = () => {
    if (stream) console.log("\n" + colors.dim(rule("─")) + "\n");
  };
  const logPath = (check: GreenlyCheck) => (logs ? logs.display(logs.pathFor(checkSlug(check.name))) : undefined);
  if (stream) {
    console.log();
    console.log(colors.cyan(colors.bold(rule("═"))));
    console.log(colors.cyan(colors.bold(center(name, width))));
    console.log(colors.cyan(colors.bold(rule("═"))));
    console.log();
  } else if (compact) {
    console.log(colors.cyan(colors.bold(`── ${name} ──`)));
  }

  /** Aborted by `--bail`, a cancelled prompt or the caller. */
  const stopper = new AbortController();
  const signal = options.signal ? AbortSignal.any([stopper.signal, options.signal]) : stopper.signal;
  let cancelled = false;
  let bailedAfter: string | undefined;

  // Only needed to compare with later runs, which is done through the saved logs.
  let files = logs ? fingerprint(await takeSnapshot(cwd)) : undefined;

  const results = new Map<string, CheckResult>();
  const describe = (check: GreenlyCheck) => {
    const slug = checkSlug(check.name);
    return {
      name: check.name,
      slug,
      command: commandText(check.command),
      fixable: check.onFail !== undefined,
      ...(typeof check.onFail === "string" ? { fix: check.onFail } : {}),
      rerun: `${invocation} ${slug}`,
    };
  };
  const finish = (
    check: GreenlyCheck,
    verdict: { status: CheckStatus; reason?: WarnReason },
    { run, durationMs }: Attempt,
    ranOn: string | undefined,
    extra: { log?: string; changedFiles?: string[] } = {},
  ) => {
    const info = describe(check);
    const log = extra.log ?? run.log;
    const before = logs?.previousEntry(info.slug);
    const path = logPath(check);
    const clean = verdict.status === "passed" || verdict.status === "fixed";
    results.set(info.slug, {
      ...info,
      ...verdict,
      durationMs: Math.round(durationMs),
      lines: countLines(log),
      ...(run.timedOut ? { timedOut: true } : {}),
      ...(extra.changedFiles ? { changedFiles: extra.changedFiles } : {}),
      ...(clean && ranOn !== undefined && before?.status === "passed" && before.files === ranOn
        ? { alreadyPassed: true }
        : {}),
      ...(clean ? {} : { output: stripVTControlCharacters(outputTail(log, path)) }),
      ...(path ? { log: path } : {}),
    });
    logs?.record(check, { ...verdict, durationMs, output: log, truncated: run.truncated, files: ranOn });
  };

  const execute = async (check: GreenlyCheck, live: boolean): Promise<Attempt> => {
    const slug = checkSlug(check.name);
    const env = options.project ? nestedEnv(process.env, options.project, slug) : undefined;
    const started = performance.now();
    const common = { live, timeout: check.timeout, signal };
    let run: CommandResult;
    if (typeof check.command === "function") {
      const saved = { ...process.env };
      Object.assign(process.env, env);
      run = await runFunction(check.command, common);
      for (const key of Object.keys(env ?? {})) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    } else {
      run = await runShell(check.command, {
        ...common,
        env,
        cwd,
        stdin: stream && !parallel,
        onSpawn: (pid) => lock?.started(slug, pid),
      });
    }
    return { run, durationMs: performance.now() - started };
  };

  const grouped = github && stream;
  /** In a parallel run in your own terminal, the running checks are listed below the finished ones. */
  const canListRunning = stream && !github && canRedraw(process.env, process.stdout.isTTY ?? false);
  const listed = new Set<string>();
  const showRunning = () => {
    if (canListRunning && parallel) setLiveLines([...listed].map((running) => `▶ ${running}...`));
  };
  /** Name and command of a check, above its output. On GitHub this opens a collapsed group. */
  const printHeader = (check: GreenlyCheck) => {
    console.log(grouped ? groupStart(`▶ ${check.name}`) : colors.bold(colors.yellow(`▶ ${check.name}`)));
    console.log(`  ${colors.cyan(commandLine(check.command))}\n`);
  };
  /** The command must start on its own line, so finish the `printed` output's last one. */
  const endGroup = (printed: string) => {
    if (grouped) console.log(`${printed === "" || printed.endsWith("\n") ? "" : "\n"}${GROUP_END}`);
  };

  /** Print how a check's command ended. `shown`: its stdout is already on screen. */
  const report = (check: GreenlyCheck, { run, durationMs }: Attempt, shown: boolean) => {
    if (!visible) return;
    const took = colors.dim(`(${formatDuration(durationMs)})`);
    const warnings = run.ok && reportsWarnings(check, run);
    if (compact) {
      if (run.ok && !warnings) console.log(`${colors.green(`✔ ${check.name}`)} ${took}`);
      else {
        console.log(`${warnings ? colors.yellow(`⚠ ${check.name}`) : colors.red(`✖ ${check.name}`)} ${took}`);
        showTail(run.log, logPath(check));
      }
      return;
    }
    if (!shown && run.stdout) process.stdout.write(run.stdout);
    const stderr = !run.ok || (warnings && hasWarnings(run.stderr)) ? run.stderr : "";
    if (grouped) {
      // On stdout, because GitHub reads stderr separately and could show it after the group's end.
      if (stderr) process.stdout.write(run.stdout === "" || run.stdout.endsWith("\n") ? stderr : `\n${stderr}`);
      endGroup(stderr || run.stdout);
    } else showStderr(stderr);
    if (!run.ok) console.log(`\n${colors.red(`✖ FAILED: ${check.name}`)} ${took}`);
    else if (warnings) {
      console.log(`\n${colors.yellow(`⚠ WARNINGS: ${check.name}`)} ${took}`);
      console.log(colors.yellow(`  Exited successfully but reported warnings.`));
    } else console.log(`\n${colors.green(`✔ PASSED: ${check.name}`)} ${took}`);
  };

  const listFiles = (changed: string[] | undefined) => {
    if (!changed) return;
    if (changed.length === 0) {
      print(colors.dim("  The fixer changed no files."));
      return;
    }
    const more = changed.length - MAX_LISTED_FILES;
    const shownFiles = changed.slice(0, MAX_LISTED_FILES).join(", ") + (more > 0 ? ` and ${more} more` : "");
    print(`  Files changed by the fixer: ${shownFiles}`);
  };

  /** Run the fixer, then the check again: a fixer that exits 0 proves nothing. */
  const fixAndVerify = async (check: GreenlyCheck, first: Attempt) => {
    if (stream) console.log(`\n  ${colors.cyan(`$ ${fixCommand(check)}`)}\n`);
    else if (compact) console.log(`  ${colors.cyan(`$ ${fixCommand(check)}`)}`);

    const slug = checkSlug(check.name);
    const before = await takeSnapshot(cwd);
    const { onFail } = check;
    const fix =
      typeof onFail === "function"
        ? await runCaptured(() => onFail({ check, error: first.run.error }), stream)
        : await runShell(onFail ?? "", {
            passthrough: stream,
            stdin: stream,
            cwd,
            signal,
            env: options.project ? nestedEnv(process.env, options.project, slug) : undefined,
            onSpawn: (pid) => lock?.started(slug, pid),
          });
    const after = before && (await takeSnapshot(cwd));
    files = logs ? fingerprint(after) : undefined;
    const changed = before && after ? changedFiles(before, after, logs?.displayBase ?? cwd) : undefined;
    const fixOutput = stream && typeof onFail === "string" ? "(output shown in the terminal)\n" : fix.log;
    const log = `${first.run.log}\n--- fix: ${fixCommand(check)} (${fix.ok ? "succeeded" : "failed"}) ---\n${fixOutput}`;

    if (!fix.ok) {
      const message = fix.log || (fix.error ? `${formatThrown(fix.error)}\n` : "");
      if (stream) {
        showStderr(fix.stderr);
        console.log(`\n${colors.red(`  Auto-fix failed for ${check.name}, please fix manually.`)}\n`);
      } else if (compact) {
        console.log(colors.red(`  Auto-fix failed for ${check.name}:`));
        showTail(message);
      }
      listFiles(changed?.length ? changed : undefined);
      finish(check, softFail(check), first, files, { log, changedFiles: changed });
      return;
    }

    if (stream) console.log(colors.dim(`\n  Running ${check.name} again to verify the fix...`));
    const again = await execute(check, false);
    const total: Attempt = { run: again.run, durationMs: first.durationMs + again.durationMs };
    const warnings = again.run.ok && reportsWarnings(check, again.run);
    const outcome = again.run.ok ? (warnings ? "warnings" : "passed") : "still failing";
    const fullLog = `${log}\n--- check again: ${outcome} ---\n${again.run.log}`;
    if (again.run.ok && !warnings) {
      print(
        stream ? `\n${colors.green(`✔ Auto-fixed: ${check.name}`)}\n` : colors.green(`  ✔ Auto-fixed: ${check.name}`),
      );
    } else if (again.run.ok) {
      print(colors.yellow(`  Auto-fixed ${check.name}, but it still reports warnings:`));
      if (visible) showTail(again.run.log, logPath(check));
    } else {
      print(colors.red(`  The fixer ran, but ${check.name} still fails:`));
      if (visible) showTail(again.run.log, logPath(check));
    }
    listFiles(changed);
    const verdict = !again.run.ok
      ? softFail(check)
      : warnings
        ? { status: "warned" as const, reason: "warnings" as const }
        : { status: "fixed" as const };
    finish(check, verdict, total, files, { log: fullLog, changedFiles: changed });
  };

  /** Decide on the fixer of a failed check, and run it when wanted. */
  const handleFailure = async (check: GreenlyCheck, attempt: Attempt) => {
    let shouldFix = autoFix;
    if (!autoFix && interactive) {
      // Loaded only when needed, so importing greenly in a config stays cheap.
      const { cancel, confirm, isCancel } = await import("@clack/prompts");
      const answer = await confirm({
        message: `Run ${fixLabel(check)} to fix ${colors.bold(check.name)}?`,
        initialValue: true,
      });
      if (isCancel(answer)) {
        cancel("Aborted.");
        cancelled = true;
        finish(check, softFail(check), attempt, files);
        stopper.abort();
        return;
      }
      shouldFix = answer;
    }
    if (shouldFix) {
      await fixAndVerify(check, attempt);
      return;
    }
    if (!interactive && !autoFix) print(colors.dim(`  Fixer available, re-run with --yes to auto-fix.`));
    else print(colors.yellow(`  Skipped fix.`));
    finish(check, softFail(check), attempt, files);
  };

  const bailOn = (check: GreenlyCheck) => {
    if (!bail || results.get(checkSlug(check.name))?.status !== "failed" || signal.aborted) return;
    bailedAfter = check.name;
    stopper.abort();
  };

  const mayFix = autoFix || interactive;
  for (const group of groups) {
    parallel = group.parallel;
    const pending = [...group.checks];
    const running = new Set<Promise<void>>();
    /** Fixers edit files, so in a parallel run they wait until no other check is reading them. */
    const toFix: { check: GreenlyCheck; attempt: Attempt }[] = [];

    const runOne = async (check: GreenlyCheck) => {
      const slug = checkSlug(check.name);
      try {
        const ranOn = files;
        if (stream && !parallel) printHeader(check);
        listed.add(check.name);
        showRunning();

        const attempt = await execute(check, stream && !parallel);
        if (attempt.run.aborted) {
          if (!parallel) endGroup(attempt.run.stdout);
          return;
        }
        listed.delete(check.name);
        // Cleared while this check's block is printed, and back below it in the end.
        if (canListRunning) setLiveLines([]);
        if (stream && parallel) printHeader(check);
        report(check, attempt, !parallel);

        if (attempt.run.ok) {
          const warnings = reportsWarnings(check, attempt.run);
          finish(check, warnings ? { status: "warned", reason: "warnings" } : { status: "passed" }, attempt, ranOn);
        } else if (check.onFail !== undefined && parallel && mayFix) {
          finish(check, softFail(check), attempt, ranOn);
          toFix.push({ check, attempt });
          separator();
          return;
        } else if (check.onFail !== undefined) {
          await handleFailure(check, attempt);
        } else {
          if (check.optional) print(colors.yellow(`  ${check.name} is optional, continuing.`));
          finish(check, softFail(check), attempt, ranOn);
        }
        separator();
        bailOn(check);
      } finally {
        listed.delete(check.name);
        showRunning();
        lock?.done(slug);
      }
    };

    while (pending.length > 0 && !signal.aborted) {
      if (running.size >= (parallel ? limit : 1)) {
        await Promise.race(running);
        continue;
      }
      const slug = lock
        ? await lock.claim(
            pending.map((c) => checkSlug(c.name)),
            signal,
          )
        : checkSlug(pending[0].name);
      if (slug === undefined) break;
      if (signal.aborted) {
        lock?.done(slug);
        break;
      }
      const [check] = pending.splice(
        pending.findIndex((c) => checkSlug(c.name) === slug),
        1,
      );
      logs?.start(check);
      const task: Promise<void> = runOne(check).finally(() => running.delete(task));
      running.add(task);
      if (!parallel) await task;
    }
    await Promise.all(running);

    for (const { check, attempt } of toFix) {
      if (signal.aborted) break;
      const slug = checkSlug(check.name);
      if (lock && (await lock.claim([slug], signal)) === undefined) break;
      try {
        print(colors.bold(`Fixing ${check.name}`));
        await handleFailure(check, attempt);
        separator();
        bailOn(check);
      } finally {
        lock?.done(slug);
      }
    }
    if (signal.aborted) break;
  }

  // Waiting for another run and parallel runs change the order, so report in config order.
  const ordered: CheckResult[] = config.checks.map(
    (check) => results.get(checkSlug(check.name)) ?? { ...describe(check), status: "not-run" },
  );
  if (bailedAfter && ordered.some((r) => r.status === "not-run")) {
    print(colors.yellow(`Bailing after ${bailedAfter} failed (--bail).\n`));
  }

  const having = (...statuses: CheckStatus[]) => ordered.filter((r) => statuses.includes(r.status));
  const passed = having("passed", "fixed").length;
  const warnedResults = having("warned");
  const failedResults = having("failed");
  const notRunResults = having("not-run");
  const warned = warnedResults.length;
  const failed = failedResults.length;
  const notRun = notRunResults.length;
  const stopped = cancelled || options.signal?.aborted === true;
  const exitCode = failed > 0 || stopped || (strict && warned > 0) ? 1 : 0;
  const diff = logs?.diff(ordered);
  const sinceLastRun = diff && diffText(diff) ? diff : undefined;
  const result: RunResult = {
    name,
    results: ordered,
    passed,
    failed,
    warned,
    notRun,
    skipped,
    ...(sinceLastRun ? { sinceLastRun } : {}),
    exitCode,
  };

  if (output === "json") {
    const { results: checks, ...totals } = result;
    const rerunFailed = exitCode === 0 && warned === 0 ? {} : { rerun: `${invocation} --failed` };
    process.stdout.write(JSON.stringify({ ...totals, ...rerunFailed, checks }, null, 2) + "\n");
  }
  if (!visible) return result;

  // In compact mode, point each problem check at its saved log so it can be read without a re-run.
  const where = (r: CheckResult) =>
    compact && r.log ? ` ${colors.dim(`→ ${r.log} (${lineCount(r.lines ?? 0)})`)}` : "";

  if (stream) console.log(colors.cyan(colors.bold(rule("═"))));
  else console.log();
  const summary =
    colors.green(`${passed} passed`) +
    (warned > 0 ? colors.dim(", ") + colors.yellow(`${warned} warned`) : "") +
    colors.dim(", ") +
    (failed > 0 ? colors.red(`${failed} failed`) : colors.dim("0 failed")) +
    (notRun > 0 ? colors.dim(", ") + colors.yellow(`${notRun} not run`) : "");
  console.log(colors.bold(`${stream ? "   " : ""}Results: ${summary}`));
  if (sinceLastRun) console.log(`Since the last run: ${diffText(sinceLastRun)}`);
  if (skipped.length > 0) console.log(colors.dim(`Skipped here (see "when"): ${skipped.join(", ")}`));
  const repeated = ordered.filter((r) => r.alreadyPassed).map((r) => r.slug);
  if (compact && repeated.length > 0) {
    console.log(
      colors.dim(`Already passed before on exactly these files: ${repeated.join(", ")}`) +
        colors.dim(` ("${invocation} logs" tells this without running them)`),
    );
  }

  if (warned > 0) {
    console.log(`\n${colors.yellow(colors.bold("Warned checks:"))}`);
    for (const r of warnedResults) {
      console.log(colors.yellow(`  • ${r.name}${REASON_LABEL[r.reason ?? "optional"]}`) + where(r));
    }
  }

  if (failed > 0) {
    console.log(`\n${colors.red(colors.bold("Failed checks:"))}`);
    for (const r of failedResults) {
      console.log(colors.red(`  • ${r.name}${r.timedOut ? " (timed out)" : ""}`) + where(r));
    }
  }

  if (notRun > 0) {
    console.log(`\n${colors.yellow(colors.bold(bailedAfter ? "Not run (--bail):" : "Not run:"))}`);
    for (const r of notRunResults) console.log(colors.yellow(`  • ${r.name}`));
  }

  if (failed > 0) {
    console.log(`\n${colors.red(colors.bold("⚠  Fix the issues above before continuing."))}\n`);
  } else if (stopped) {
    console.log(`\n${colors.red(colors.bold("✖  Stopped before every check ran."))}\n`);
  } else if (warned > 0 && strict) {
    console.log(`\n${colors.red(colors.bold("✖  Strict mode: warned checks fail the run."))}\n`);
  } else if (warned > 0) {
    console.log(`\n${colors.yellow(colors.bold("⚠  No failures, but some checks warned."))}\n`);
  } else {
    console.log(`\n${colors.green(colors.bold("✔  All checks passed!"))}\n`);
  }

  if (github) for (const r of failedResults) console.log(failureAnnotation(r));

  return result;
}
