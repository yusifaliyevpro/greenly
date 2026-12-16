<h1>
  <img src="https://raw.githubusercontent.com/yusifaliyevpro/greenly/main/assets/greenly.svg" alt="" height="34" align="center" />
  greenly
</h1>

[![npm version](https://img.shields.io/npm/v/greenly?color=3fb950&label=npm)](https://www.npmjs.com/package/greenly)
[![npm downloads](https://img.shields.io/npm/dm/greenly?color=3fb950)](https://www.npmjs.com/package/greenly)
[![unpacked size](https://img.shields.io/npm/unpacked-size/greenly?color=3fb950)](https://www.npmjs.com/package/greenly)
[![Socket Badge](https://badge.socket.dev/npm/package/greenly/1.0.1)](https://socket.dev/npm/package/greenly)
[![PR Checks](https://github.com/yusifaliyevpro/greenly/actions/workflows/pr-checks.yml/badge.svg)](https://github.com/yusifaliyevpro/greenly/actions/workflows/pr-checks.yml)
[![license](https://img.shields.io/npm/l/greenly?color=3fb950)](https://github.com/yusifaliyevpro/greenly/blob/main/LICENSE)

> Config-driven project check runner. Define your lint / format / typecheck / test / custom steps once in `greenly.config.ts` and run them with a single command.

## Why greenly

**greenly runs all your lint, format, typecheck, test, build, and custom checks from one config file with a single command.**

Instead of pushing and waiting for CI to catch a formatting slip or a type error, run
`pnpm greenly` before you open a PR. It puts your CI checks and local checks in the same
place, so if everything is green locally, it is green in CI. Checks run in order with
their output streamed live, and greenly offers to auto-fix the ones that have a fixer.

It works where your tools do. In an interactive terminal greenly prompts before running a
fixer; in an **agent terminal or CI (non-TTY)** it skips prompts and just reports pass or
fail, so it never hangs and an agent can run `greenly` directly.

## Quick start

Run this and greenly sets everything up for you, based on the tools your project already uses:

```bash
pnpx greenly init
```

For CI or AI agents, `pnpx greenly init --yes` does the same without questions (see `greenly init --help`).

## Install

Or set it up manually:

```bash
pnpm add -D greenly
```

Create a `greenly.config.ts` at your project root:

```ts
import { defineConfig } from "greenly";

export default defineConfig({
  name: "MyProject",
  checks: [
    { name: "TypeScript", command: "pnpm tsc --noEmit" },
    { name: "Format", command: "pnpm oxfmt --check", onFail: "pnpm oxfmt" },
    { name: "Lint", command: "pnpm oxlint" },
    { name: "Build", command: "pnpm build", optional: true },
  ],
});
```

Run it:

```bash
pnpm greenly
```

Or wire it into your scripts so `pnpm check` works too:

```json
{
  "scripts": {
    "check": "greenly"
  }
}
```

## How it works

- Checks run **in order**. Each `command` runs in your shell with its output streamed live, so failures show up immediately.
- If a check fails and declares an `onFail`, greenly asks **Yes/No** whether to run the fixer. The check then **runs again**, and only counts as fixed when it passes. In git projects greenly also lists the files the fixer changed.
- A check is **warned** (not clean, but not blocking) when:
  - it is marked `optional: true` and fails, or
  - its command exits `0` but prints warnings (the summaries of oxlint, ESLint, Biome, Stylelint, Clippy and React Doctor are known, e.g. `Found 2 warnings and 0 errors.`), so nobody (human or AI agent) mistakes it for a clean run. Set `ignoreWarnings: true` on a check to opt out.
- greenly exits with code `1` if any non-optional check is still failing (with `--strict`, also if any check warned), otherwise `0`.
- In a monorepo, greenly uses the nearest `greenly.config.*` in the current folder or a parent (up to the repository root) and runs the commands from that config's folder.
- Every run saves each check's output (pass or fail) to `node_modules/.cache/greenly/logs/<check>.log`, plus a `last-run.json` summary. A full run replaces all logs; `greenly oxlint oxfmt` replaces only those two. Read them later with `greenly logs`, without running the checks again.
- Two runs in the same project (another agent, you, or parallel CI steps) wait for each other only when they need to:
  - Runs of named checks that share no check (`greenly typescript oxlint` and `greenly clippy`) run at the same time.
  - If they share a check, only that check waits, until the other run has finished it. The run does its other checks first, so their order can change.
  - A full run (`greenly` with no names) never overlaps with any other run, so two slow test suites never fight over RAM. `greenly --failed` counts as a run of named checks.
- A check may itself run greenly for other checks of the project. Running itself again is an error instead of an endless loop.
- Stopping greenly also stops the commands it started. If greenly is force-killed and can't do that, the next run ends the leftover commands it finds.

### Parallel runs

`greenly --parallel` (or `parallel: true` in the config) runs up to 4 checks at the same time; `--parallel=8` or `parallel: 8` sets the number. To run only some checks at the same time, put `parallel: true` on those instead:

```ts
checks: [
  { name: "TypeScript", command: "pnpm tsc --noEmit", parallel: true }, // these two run together
  { name: "Lint", command: "pnpm oxlint", parallel: true },
  { name: "Tests", command: "pnpm test" }, // then this one
  { name: "Build", command: "pnpm build" }, // then this one
];
```

- In your terminal the running checks are listed at the bottom (`▶ Tests...`). Each check's output is printed in one piece above them when it finishes.
- Fixers edit files, so they run after the checks running at the same time have finished.
- Checks keep their order, so only neighbors with `parallel: true` run together.
- With parallel on for the whole config, `parallel: false` on a check makes it run alone: after the checks before it, and before the ones after it. Use it for checks that write files others read, like a build or code generation.

### Where a check runs

`when` limits a check to some environments:

```ts
checks: [
  { name: "Lint", command: "pnpm oxlint" }, // everywhere
  { name: "Build", command: "pnpm build", when: "ci" },
  { name: "Tests", command: "pnpm test", when: ["ci", "agent"] },
  { name: "Doctor", command: "pnpm doctor", when: (env) => !env.agent },
];
```

- `"local"`: your own terminal. `"ci"`: the `CI` env var is set. `"agent"`: an AI agent's terminal. An agent working inside CI is both `ci` and `agent`.
- Skipped checks are named in the summary. `greenly build` runs the check anyway, because you asked for it.

### In AI agent terminals

In AI agent terminals (Claude Code, Cursor, Codex, Gemini CLI, Copilot CLI, ...), greenly keeps the output small so agents don't need to `tail` it and run the checks again:

- Output is **compact**: one line per passing check, and the last 40 lines of each failing or warned check. The summary points each problem check at its saved log file (`→ node_modules/.cache/greenly/logs/tests.log (412 lines)`). Use `--verbose` for the full live output.
- After fixing, `greenly --failed` runs only the checks that failed, warned or did not run last time, and checks added since.
- The summary compares with the last run: `Since the last run: 2 now passing (oxlint, tests), 1 still failing (build)`.
- In git projects, `greenly logs` tells whether any file changed since each check ran. If none did, the results still hold and there is no need to run the checks again.
- greenly never prompts there, even when the agent's terminal is a TTY.
- A short usage box is printed after the run. Its last line names `-nh` (`--no-hints`), which hides it on later runs to save the agent's context.

Normal terminals and plain CI keep the full streamed output and show no box.

Two optional extras, added by `greenly init` (they also work in a project that already has a config):

- `greenly init --agents` adds a short section about greenly to `AGENTS.md`. Running it again updates only that section.
- `greenly init --stop-hook` adds a [Claude Code Stop hook](https://code.claude.com/docs/en/hooks) to `.claude/settings.json`. When Claude wants to finish, greenly runs the checks, and sends Claude back with the errors if any fails. Checks that already ran on exactly the same files are not run again, and Claude is let go when it is sent back but changes nothing.

## Use it in CI

The same command you run locally is the command CI runs. Replace your separate check
steps with one:

```diff
       - run: pnpm install --frozen-lockfile

-      - name: TypeScript
-        run: pnpm tsc --noEmit
-
-      - name: Oxfmt
-        run: pnpm fmt:check
-
-      - name: Oxlint
-        run: pnpm lint
-
-      - name: Tests
-        run: pnpm test
-
-      - name: Build
-        run: pnpm build
-
-      - name: Version
-        run: node --no-warnings scripts/version-check.ts
-
+      # pnpm greenly
+      - name: Run checks
+        run: pnpm check
```

In GitHub Actions greenly turns these on by itself:

- **Log groups:** each check's output is a collapsed line in the job log that you click to open.
- **Annotations:** each failed check is an error at the top of the run page, with the end of its output.
- **Job summary:** a table on the run page with the result and time of each check.

## Examples in the wild

Real `greenly.config.ts` files that mix the usual checks with project-specific ones:

- [**vscode-icons**](https://github.com/yusifaliyevpro/vscode-icons/blob/main/greenly.config.ts) - adds custom "Sorted Icons" (auto-fixed), "Icon Integrity", and "Version Check" steps, so the icon set and version bump are validated by the same command as everything else instead of a separate script nobody remembers to run.
- [**countries**](https://github.com/yusifaliyevpro/countries/blob/main/greenly.config.ts) - alongside typecheck / format / lint / test / build, a custom "Sorted data" check keeps the country dataset in order and auto-sorts it on failure, so a misordered entry can never slip into a PR.
- [**Azerbaijan GitHub Community / blog**](https://github.com/azerbaijan-git-community/blog/blob/main/greenly.config.ts) - a custom "Validate Posts" check runs on every contribution, so a malformed blog post is caught automatically instead of during review.
- [**Azerbaijan GitHub Community / showcase**](https://github.com/azerbaijan-git-community/showcase/blob/main/greenly.config.ts) - a custom "Validate projects" check verifies each submitted showcase entry, so contributor PRs are checked the same way locally and in CI.

## Config reference

| Field                     | Type                                                                  | Description                                                                      |
| ------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `name`                    | `string?`                                                             | Project name shown in the banner.                                                |
| `parallel`                | `boolean \| number?`                                                  | Run checks at the same time (up to 4, or the given number). Off by default.      |
| `checks`                  | `Check[]`                                                             | Ordered list of checks.                                                          |
| `checks[].name`           | `string`                                                              | Label shown while running and in the summary. Must be unique.                    |
| `checks[].command`        | `string \| (ctx) => void \| Promise<void>`                            | Shell command (e.g. `"pnpm tsc --noEmit"`), or a function run in-process.        |
| `checks[].onFail`         | `string \| (ctx) => void \| Promise<void>`                            | Fixer run (after a Yes/No prompt) when the check fails.                          |
| `checks[].optional`       | `boolean?`                                                            | When `true`, a failure warns instead of failing the run.                         |
| `checks[].ignoreWarnings` | `boolean?`                                                            | When `true`, warnings in a passing command's output are not reported.            |
| `checks[].timeout`        | `number?`                                                             | Milliseconds after which the check is stopped and fails. No limit by default.    |
| `checks[].when`           | `"local" \| "ci" \| "agent"`, an array of them, or `(env) => boolean` | Where the check runs. Everywhere by default.                                     |
| `checks[].parallel`       | `boolean?`                                                            | `true`: run together with neighbors that have it too. `false`: always run alone. |

A wrong value or two checks with the same name stop greenly with an error. Unknown fields (`onfail`) are ignored with a warning.

`command` can be a function instead of a shell string. It may be async, and it must **throw** (or reject) to mark the check as failed. When it throws, greenly prints only the error's `message` (and its `cause` if present) - not a stack trace - so make the message descriptive:

```ts
export default defineConfig({
  checks: [
    {
      name: "Env vars",
      command: () => {
        if (!process.env.API_KEY) throw new Error("API_KEY is not set");
      },
    },
  ],
});
```

The function gets a context: `log()` prints a line, `warn()` prints one and reports the check as having warnings, and `signal` is aborted when the check times out or the run is stopped. Everything the function prints, `console.log` included, is saved in the check's log:

```ts
{
  name: "API",
  timeout: 10_000,
  command: async ({ warn, signal }) => {
    const res = await fetch("https://api.example.com/health", { signal });
    if (!res.ok) throw new Error(`API returned ${res.status}`);
    if (res.headers.has("deprecation")) warn("This API version is deprecated");
  },
}
```

`onFail` can also be a function, useful for custom fix logic:

```ts
export default defineConfig({
  checks: [
    {
      name: "Generated files",
      command: "pnpm verify:generated",
      onFail: async ({ check }) => {
        await regenerate();
        console.log(`Regenerated files for ${check.name}`);
      },
    },
  ],
});
```

### Config file formats

Any of these are auto-discovered in the current folder, then each parent folder up to the repository root (nearest folder wins, then this order):

```
greenly.config.ts   greenly.config.mts   greenly.config.cts
greenly.config.js   greenly.config.mjs   greenly.config.cjs
greenly.config.json
```

For autocomplete in `greenly.config.json`, start it with `"$schema": "./node_modules/greenly/schema.json"`.

## CLI

| Command / Flag         | Description                                                                                                                                                                  |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `greenly`              | Run the checks from `greenly.config.*`.                                                                                                                                      |
| `greenly init`         | Set up a config by answering a few questions, then install greenly. `--yes` asks nothing; `--agents` and `--stop-hook` set up AI agents. All options: `greenly init --help`. |
| `greenly <check>...`   | Run only the named checks, e.g. `greenly oxlint tests`. A check's name is its lowercase `name` with spaces as dashes (`Expo Doctor` -> `expo-doctor`).                       |
| `-y`, `--yes`, `--fix` | Auto-run every `onFail` fixer without prompting (great for CI / agents).                                                                                                     |
| `--no-fix`             | Run all checks, never prompt or fix, just report.                                                                                                                            |
| `--strict`             | Warned checks (warnings, failed optional checks) also exit `1`.                                                                                                              |
| `--parallel`           | Run checks at the same time, up to 4 or `--parallel=<n>`. `--no-parallel` runs one at a time, whatever the config says.                                                      |
| `--failed`             | Run only the checks that failed, warned or did not run in the last run, and checks added since.                                                                              |
| `--bail`               | Stop at the first failed check. The rest are reported as not run.                                                                                                            |
| `--list`               | List the checks with their commands and fixers, without running them. Works with `--json`.                                                                                   |
| `--json`               | Print only a JSON report (no prompts, no live output): status, output tail, log file, fixer, changed files and rerun command of each check.                                  |
| `--verbose`            | Stream the full output in AI agent terminals too.                                                                                                                            |
| `-nh`, `--no-hints`    | Don't print the usage box shown in AI agent terminals.                                                                                                                       |
| `greenly logs`         | List the last run's checks with status, duration and log file, and whether files changed since. Prints no log contents.                                                      |
| `greenly logs <check>` | Print the saved output of the named checks. `--failed` prints all failed, warned and not-run ones; `--json` prints the summary file.                                         |
| `-v`, `--version`      | Print the version.                                                                                                                                                           |
| `-h`, `--help`         | Show help.                                                                                                                                                                   |

When stdout is **not a TTY** (CI, piped output), greenly is non-interactive by default, so it never prompts and nothing hangs. Use `--yes` there to auto-apply fixes.

Mistyped flags and check names get a suggestion: `Unknown check: oxlnt (did you mean oxlint?)`.

## Use it from code

```ts
import { loadConfig, runChecks } from "greenly";

const { exitCode, results } = await runChecks(await loadConfig(), { checks: ["oxlint"], parallel: true });
```

`runChecks` prints nothing by default (`output: "stream"` or `"compact"` change that), never prompts, saves no logs, and resolves even when checks fail. It also takes `autoFix`, `strict`, `bail`, `cwd` and an abort `signal`.

## Demo

Here is `pnpm check` running greenly on a real project ([**vscode-icons**](https://github.com/yusifaliyevpro/vscode-icons/blob/main/greenly.config.ts)):

![greenly running pnpm check](https://raw.githubusercontent.com/yusifaliyevpro/greenly/main/assets/greenly-run.gif)

## Contributing

If you face any problem, please open a PR or issue according to [CONTRIBUTING.md](CONTRIBUTING.md).

## License

LGPL-2.1-or-later © [Yusif Aliyev](https://yusifaliyevpro.com)
