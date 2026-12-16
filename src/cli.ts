#!/usr/bin/env node
import { dirname, join, relative, resolve } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { agentHints, invocation } from "./lib/agent";
import {
  INIT_FLAGS,
  KNOWN_FLAGS,
  LOGS_FLAGS,
  parseArgs,
  parseInitArgs,
  parseLogsArgs,
  resolveMode,
  stripSeparator,
} from "./lib/args";
import { captureOutput, writeThrough } from "./lib/capture";
import { colors } from "./lib/colors";
import { ConfigInvalidError, ConfigLoadError, ConfigNotFoundError, loadGreenlyConfig } from "./lib/config";
import { writeJobSummary } from "./lib/github";
import { runInit } from "./lib/init";
import { listChecks } from "./lib/list";
import { printAbove } from "./lib/live";
import type { Holder } from "./lib/lock";
import { CACHE_DIR, needsRerun, readManifest } from "./lib/logs";
import { isNested } from "./lib/nested";
import { RESERVED_NAMES, checkSlug, reservedChecks, selectChecks } from "./lib/select";
import { recursiveChecks, runSession } from "./lib/session";
import { showLogs } from "./lib/show-logs";
import { runStopHook } from "./lib/stop-hook";
import { withSuggestion } from "./lib/suggest";
import { detectLockfiles, detectPackageManager, installCommand } from "./lib/utils";
import { checkForUpdate } from "./lib/version";
import type { UpdateInfo } from "./lib/version";
import { detectEnvironment, splitByWhen } from "./lib/when";

const HELP = `${colors.bold("greenly")} - config-driven project check runner

${colors.bold("Usage")}
  greenly [options] [check...]
  greenly init        Set up a greenly.config file (see "greenly init --help")
  greenly logs        Show the saved output of the last run (see "greenly logs --help")

  Checks are named by their lowercase name with spaces as dashes, e.g.
  "greenly oxlint tests" runs only "Oxlint" and "Tests". No names runs all.

${colors.bold("Options")}
  -y, --yes, --fix   Auto-run every onFail fixer without prompting (CI / agents)
      --no-fix       Run all checks, never prompt or fix, just report
      --strict       Warned checks (warnings, failed optional checks) also exit 1
      --parallel     Run checks at the same time (up to 4, or --parallel=<n>)
      --no-parallel  Run one check at a time, even if the config says parallel
      --failed       Run only the checks that failed, warned or did not run last time
      --bail         Stop at the first failed check
      --list         List the checks, their commands and fixers, without running them
      --json         Print only a JSON report (no prompts, no live output)
      --verbose      Stream full output in AI agent terminals too
  -nh, --no-hints    Don't print the usage box shown in AI agent terminals
  -v, --version      Print version
  -h, --help         Show this help

  The last output of each check is saved in node_modules/.cache/greenly.
  Runs of named checks in one project wait for each other only on the checks
  they share. A run of all checks never overlaps with another run.

${colors.bold("Config")}
  Add a greenly.config.{ts,js,mts,mjs,cts,cjs,json} file (found in the current
  folder or the nearest parent, up to the repository root):

    import { defineConfig } from "greenly";

    export default defineConfig({
      name: "MyProject",
      checks: [
        { name: "TypeScript", command: "pnpm tsc --noEmit" },
        { name: "Format", command: "pnpm oxfmt --check", onFail: "pnpm oxfmt" },
        { name: "Lint", command: "pnpm oxlint" },
      ],
    });
`;

const LOGS_HELP = `${colors.bold("greenly logs")} - show the saved output of the last run, without re-running

${colors.bold("Usage")}
  greenly logs              One line per check: status, duration, lines, log file
  greenly logs <check...>   The saved output of the named checks
  greenly logs --failed     The saved output of failed, warned and not-run checks

${colors.bold("Options")}
      --json        Print the saved manifest (last-run.json)
  -h, --help         Show this help
`;

const INIT_HELP = `${colors.bold("greenly init")} - set up greenly in this project

${colors.bold("Usage")}
  greenly init               Answer a few questions
  greenly init --yes         No questions: every detected tool, greenly.config.ts, "check" script

${colors.bold("Options")}
  -y, --yes                  Never ask (CI / agents); refuses to replace an existing config
      --checks <a,b>         Checks to include, e.g. typescript,oxlint,vitest
      --ext <ext>            Config format: ts, mts, cts, js, mjs, cjs or json
      --name <name>          Project name shown in the banner
      --script <name>        package.json script to add (default: check)
      --install              Install greenly
      --no-install           Don't install greenly
      --force                Replace an existing config and script
      --agents               Add a greenly section to AGENTS.md
      --stop-hook            Add a Claude Code hook that keeps the agent going while checks fail
  -h, --help                 Show this help

  With an existing config, --agents and --stop-hook only add their own part.
`;

/** Print an "update available" notice with the command to update. */
function printUpdateNotice(info: UpdateInfo): void {
  const pm = detectPackageManager(process.env.npm_config_user_agent, detectLockfiles(process.cwd()));
  console.log(colors.yellow(`Update available: greenly ${colors.dim(info.current)} -> ${colors.bold(info.latest)}`));
  console.log(colors.bold(installCommand(pm)) + "\n");
}

/** Say which run, and which of its checks, we are waiting for. stderr keeps `--json` output clean. */
function reportWait({ pid, check }: Holder, waitingForCheck: boolean): void {
  const text = waitingForCheck
    ? `Check "${check}" is already running in another greenly run (pid ${pid}), waiting for it to finish...`
    : `Another greenly run (pid ${pid}${check ? `, now on "${check}"` : ""}) is running checks here, waiting for it to finish...`;
  printAbove(() => console.error(colors.yellow(text)));
}

/** Report an error that stops greenly before any check runs. With `--json`, also as JSON on stdout. */
function fail(json: boolean, message: string, hint?: string): void {
  console.error(colors.red(message));
  if (hint) console.error(hint);
  if (json) console.log(JSON.stringify({ exitCode: 1, error: hint ? `${message}\n${hint}` : message }, null, 2));
  process.exitCode = 1;
}

/** Report unknown options, with the likely intended ones and the help command. */
function failUnknown(json: boolean, unknown: string[], known: ReadonlySet<string>, helpCommand: string): void {
  const names = unknown.map((flag) => withSuggestion(flag, [...known])).join(", ");
  fail(json, `Unknown option${unknown.length > 1 ? "s" : ""}: ${names}`, `Run "${helpCommand}" for usage.`);
}

async function main(): Promise<void> {
  const argv = stripSeparator(process.argv.slice(2));

  if (argv[0] === "init") {
    const args = parseInitArgs(argv.slice(1));
    if (args.help) console.log(INIT_HELP);
    else if (args.unknown.length > 0) failUnknown(false, args.unknown, INIT_FLAGS, "greenly init --help");
    else if (args.missing.length > 0) fail(false, `Missing value for ${args.missing.join(", ")}`);
    else process.exitCode = await runInit(args);
    return;
  }

  if (argv[0] === "stop-hook") {
    await runStopHook();
    return;
  }

  if (argv[0] === "logs") {
    const args = parseLogsArgs(argv.slice(1));
    if (args.help) console.log(LOGS_HELP);
    else if (args.unknown.length > 0) failUnknown(args.json, args.unknown, LOGS_FLAGS, "greenly logs --help");
    else process.exitCode = await showLogs(args);
    return;
  }

  const parsed = parseArgs(argv);

  if (parsed.help) {
    console.log(HELP);
    return;
  }
  if (parsed.version) {
    console.log(pkg.version);
    return;
  }
  if (parsed.unknown.length > 0) {
    failUnknown(parsed.json, parsed.unknown, KNOWN_FLAGS, "greenly --help");
    return;
  }

  const isTTY = process.stdout.isTTY ?? false;
  const env = detectEnvironment(process.env);
  // Prompts read stdin, which can be closed or piped (git hooks) while stdout is a terminal.
  const mode = resolveMode(parsed, isTTY && (process.stdin.isTTY ?? false), env.agent);
  const json = mode.output === "json";
  const startCwd = process.cwd();

  // Aside: check npm for a newer greenly while the checks run. Non-blocking,
  // never throws, skipped on non-TTY (CI/agents). Reported at the end. Starting
  // it here (rather than after the checks) overlaps the network round-trip with
  // the checks so the result is ready by the time they finish — the notice adds
  // no delay before exit. fetchLatestVersion's timeout is starvation-aware, so
  // the config load / checks blocking the loop don't abort this healthy fetch.
  const updateCheck = isTTY && !json && !parsed.list ? checkForUpdate(pkg.name, pkg.version) : null;

  try {
    // A console.log in the config would break the JSON on stdout.
    const { config, configFile, unknownFields } = json
      ? await captureOutput(
          (chunk) => writeThrough(chunk, "stderr"),
          () => loadGreenlyConfig(),
        )
      : await loadGreenlyConfig();
    for (const field of unknownFields) console.error(colors.yellow(`⚠ Unknown config field, ignored: ${field}`));
    const slugs = config.checks.map((c) => checkSlug(c.name)).filter((s) => !RESERVED_NAMES.has(s));
    for (const check of reservedChecks(config.checks)) {
      console.error(
        colors.yellow(
          `⚠ Check "${check.name}" can't be run by name: "greenly ${checkSlug(check.name)}" is a subcommand. Change that check name.`,
        ),
      );
    }

    const configDir = dirname(configFile);
    const cacheDir = join(configDir, CACHE_DIR);

    const run = invocation(process.env, detectLockfiles(configDir));
    const { active, skipped } = splitByWhen(config.checks, env);

    const names = [...parsed.names];
    if (parsed.failed) {
      const manifest = readManifest(cacheDir);
      if (!manifest) {
        fail(json, "--failed: no saved run yet. Run greenly once without --failed first.");
        return;
      }
      // Checks renamed or removed since the last run are dropped.
      const current = new Set(config.checks.map((c) => checkSlug(c.name)));
      names.push(...needsRerun(manifest).filter((slug) => current.has(slug)));
      // Checks added to the config since then have never run.
      const saved = new Set(manifest.checks.map((e) => e.slug));
      names.push(...active.map((c) => checkSlug(c.name)).filter((slug) => !saved.has(slug)));
      if (names.length === 0) {
        if (json) console.log(JSON.stringify({ name: config.name, exitCode: 0, checks: [] }, null, 2));
        else console.log(colors.green("No failed, warned or not-run checks in the last run."));
        return;
      }
    }

    const { selected: named, unknown } = selectChecks(config.checks, names);
    if (unknown.length > 0) {
      const known = [...slugs, ...RESERVED_NAMES];
      fail(
        json,
        `Unknown check${unknown.length > 1 ? "s" : ""}: ${unknown.map((n) => withSuggestion(n, known)).join(", ")}`,
        `Available checks: ${slugs.join(", ")}`,
      );
      return;
    }
    if (parsed.list) {
      console.log(listChecks(config.name ?? "greenly", named, { json, env, invocation: run }));
      return;
    }
    // Naming a check runs it whatever its `when` says.
    const full = names.length === 0;
    const selected = full ? active : named;
    if (selected.length === 0) {
      const all = skipped.map((c) => c.name);
      if (json) console.log(JSON.stringify({ name: config.name, exitCode: 0, skipped: all, checks: [] }, null, 2));
      else console.log(colors.yellow(`No checks to run here: all are skipped by "when" (${all.join(", ")}).`));
      return;
    }
    const recursive = recursiveChecks(configDir, selected);
    if (recursive.length > 0) {
      const list = recursive.map((slug) => `"${slug}"`).join(", ");
      fail(
        json,
        `Check ${list} started this greenly run, which would start it again without end.`,
        `Name the checks to run inside it, without ${list}.`,
      );
      return;
    }

    // Commands are written relative to the config, so run them from its folder (monorepos).
    if (resolve(configDir) !== resolve(process.cwd())) {
      if (!json) console.log(colors.dim(`Using ${relative(process.cwd(), configFile)}`));
      process.chdir(configDir);
    }

    // A greenly inside a check prints into that check's group, and its result is part of the outer table.
    const github = process.env.GITHUB_ACTIONS === "true" && !isNested(process.env);
    const result = await runSession({
      config,
      configDir,
      displayBase: startCwd,
      selected,
      full,
      onWait: reportWait,
      options: { ...mode, github, invocation: run, skipped: full ? skipped.map((c) => c.name) : [] },
    });
    if (github) writeJobSummary(result, process.env.GITHUB_STEP_SUMMARY);
    // Set exitCode instead of process.exit() so pending async handles (e.g. an
    // undici socket left open by a fetch in a function check) close cleanly.
    process.exitCode = result.exitCode;

    const update = updateCheck ? await updateCheck : null;
    if (update) printUpdateNotice(update);

    if (parsed.hints && env.agent && !json) {
      console.log(agentHints(run, slugs) + "\n");
    }
  } catch (error) {
    if (
      error instanceof ConfigNotFoundError ||
      error instanceof ConfigInvalidError ||
      error instanceof ConfigLoadError
    ) {
      fail(json, error.message);
      return;
    }
    throw error;
  }
}

await main();
