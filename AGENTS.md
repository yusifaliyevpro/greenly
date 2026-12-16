# AGENTS.md

Guidance for working in this repo.

## What this is

`greenly` is a public npm CLI (name owned by `yusifaliyevpros`) that runs project checks
(lint / format / typecheck / test / build) defined in a `greenly.config.*` file. It replaces a
hand-copied `scripts/pr-checks.ts` that had drifted across the author's projects (`filmisbest`,
`yusifaliyevpro`, `az-git-community/website`). Run it with `pnpm greenly`, or wire `"check": "greenly"`
and run `pnpm check`.

The package exposes **both**:

- a **bin** (`greenly` -> `dist/cli.js`), and
- a **library export** (`import { defineConfig } from "greenly"`).

## Source layout

Only `index.ts` and `cli.ts` live at the root of `src/`; everything else is in `src/lib/`.

- `src/cli.ts` - bin entry (shebang). Parses flags, loads config, runs checks, sets exit code. Also
  kicks off a non-blocking npm update check (TTY only) and prints an "update available" notice at the end.
- `src/index.ts` - library entry: `defineConfig`, `runChecks`, `loadConfig` and the public types.
- `src/lib/api.ts` - the public `runChecks` / `loadConfig`. Imports everything lazily, because each
  `greenly.config.*` imports the package just for `defineConfig`.
- `src/lib/types.ts` - `GreenlyConfig`, `GreenlyCheck`, `CheckContext`, ... (JSDoc every field). A new field also
  goes into `CHECK_FIELDS` / `CONFIG_FIELDS` in `config.ts`, `schema.json` (a test compares them) and the README.
- `src/lib/define-config.ts` - `defineConfig` (identity, for inference).
- `src/lib/config.ts` - `loadGreenlyConfig` via `jiti` (zero-dep runtime TS loader); `findConfigFile`; `validateConfig` (wrong values and
  duplicate slugs throw, unknown fields are returned for a warning); `ConfigNotFoundError` / `ConfigInvalidError` / `ConfigLoadError`.
- `src/lib/runner.ts` - `runChecks`: the scheduler (sequential or parallel), fix + verify, output and summary.
- `src/lib/exec.ts` - runs one command: `runShell`, `runFunction` (with the `CheckContext`), `runCaptured`. Timeouts
  and aborts end the whole process tree.
- `src/lib/process-tree.ts` - `killTree`, `processStartTime` (tells a process from a later one with the same pid), and
  the live children to end on Ctrl+C.
- `src/lib/capture.ts` - `captureOutput`: `process.stdout/stderr.write` inside a function check goes to its log.
  `AsyncLocalStorage` keeps parallel checks apart.
- `src/lib/session.ts` - `runSession`: `runChecks` with the lock and the log store; used by the CLI and the stop hook.
- `src/lib/nested.ts` - env var that tells a greenly inside a check which checks run above it: it must not wait for
  that run, and must not run those checks again.
- `src/lib/git.ts` - `takeSnapshot` (content hash of every non-ignored file), `fingerprint`, `changedFiles`.
  `undefined` when unsure, so a result is never wrongly called still valid.
- `src/lib/live.ts` - the list of running checks at the bottom of a TTY in a parallel run. Anything printed while it
  is shown must go through `printAbove`.
- `src/lib/github.ts` - GitHub Actions output: log groups, one annotation per failed check, and the job summary
  table. On when `GITHUB_ACTIONS` is `true`, except inside another greenly's check (groups can't nest).
- `src/lib/when.ts` - `detectEnvironment`, `splitByWhen`. Naming a check on the command line ignores `when`.
- `src/lib/suggest.ts` - "did you mean" for flags, checks and config fields.
- `src/lib/list.ts` - `greenly --list`.
- `src/lib/stop-hook.ts` - `greenly stop-hook`, called by Claude Code. Runs only checks without a result for the
  current files; stdout must be only the hook's JSON.
- `src/lib/agent-setup.ts` - the AGENTS.md section and the Stop hook settings written by `greenly init`.
- `src/lib/args.ts` - `parseArgs` / `resolveMode` (pure, unit-tested).
- `src/lib/warnings.ts` - `hasWarnings`: detects warning markers in a passing command's output (pure, unit-tested).
  Patterns must match linter summaries only, since stderr (Node and package manager noise) is scanned too.
- `src/lib/select.ts` - `checkSlug` / `selectChecks`: CLI check names (`greenly oxlint tests`) are the lowercase
  `name` with whitespace as dashes.
- `src/lib/agent.ts` - `isAgentEnv` (same env-var list oxlint uses), `invocation` (how greenly was started, e.g.
  `pnpm check` / `npm run check --`), `agentHints` (the usage box printed after a run in AI agent terminals only).
  Box text states facts, no directives.
- `src/lib/tail.ts` - `TailBuffer`: captured stdout/stderr keep only the last 1 MiB.
- `src/lib/logs.ts` - `LogStore`: saves each check's last output to `node_modules/.cache/greenly/logs/<slug>.log`
  plus a `last-run.json` manifest (atomic writes, best-effort, never breaks a run). `begin(all, selected, full)`:
  a full run replaces every log, a partial run only the selected ones. Named runs can overlap, so each save
  re-reads the manifest inside `withGuard` and changes only its own entries, and `start(check)` (not `begin`)
  deletes a check's old log. `needsRerun` feeds `--failed`, `diff` the "Since the last run" line.
- `src/lib/show-logs.ts` - `greenly logs` (summary, named logs, `--failed`, `--json`). No `--tail` on purpose:
  agents pipe through their own shell tools.
- `src/lib/guard.ts` - `withGuard`: a `guard` file held for milliseconds around each read + rewrite of a shared
  cache file (synchronous, not reentrant, stale ones are taken over). Also `writeAtomic` and `isAlive`.
- `src/lib/lock.ts` - `RunLock`: `node_modules/.cache/greenly/runs.json` lists the live runs in arrival order with
  the check (slug) each is running. A full run waits for every earlier run and makes later ones wait; named runs
  (`--failed` too) go together and only take turns per check. `claim(slugs)` takes the first free check, so a busy
  one moves behind the free ones. A held check always finishes without needing another one, so runs can't deadlock
  (that is why a parallel run releases a failed check and claims it again for its fixer). Entries of dead or reused
  pids are dropped, and the commands they left running are ended; a run leaves the list at the end, on errors and on
  Ctrl+C.
- `src/lib/colors.ts` - tiny zero-dep ANSI helper (respects `NO_COLOR` / TTY).
- `src/lib/utils.ts` - package-manager helpers shared by `cli.ts` and `init.ts`: `PackageManager`,
  `detectPackageManager`, `detectLockfiles`, `installCommand` (the "install latest" / update command).
- `src/lib/version.ts` - version helpers: `compareVersions` / `isNewer` (pure), `fetchLatestVersion`
  and `checkForUpdate` (best-effort npm lookup that never throws, times out, and returns `null` on any
  failure so the CLI stays silent offline).
- `src/lib/init.ts` - `greenly init` scaffolder. Pure helpers (`buildChecks`, `renderConfig`, `withCheckScript`,
  `formatLike`, `scriptFits`, `CHECK_PRESETS`, `shouldOfferInstall`, ...) are unit-tested; `runInit` orchestrates.
  Every question has a flag, and `--yes` asks nothing. The package manager comes from the lockfile first here
  (`npx greenly init` in a pnpm project writes pnpm commands). Each entry in `CHECK_PRESETS` is gated by its own
  `detect(project)` (usually one dependency, via `dep()`), so only tools in the project are offered. Scripts are
  preferred over raw commands when `scriptFits` (they run that tool and end on their own). Add a new built-in check
  by appending an entry. The install step is skipped when greenly is already a devDependency at the latest version
  (per the root package.json, never node_modules).

## Config

`greenly.config.{ts,js,mts,mjs,cts,cjs,json}`, discovered in the cwd or the nearest parent folder (stops at a `.git` folder); the CLI then `chdir`s to the config folder so commands, fixers and function checks run from there. Authored with `defineConfig`:

```ts
import { defineConfig } from "greenly";

export default defineConfig({
  name: "MyProject", // banner title (defaults to package.json name, then the dir name); rules widen for long names
  checks: [
    { name: "TypeScript", command: "pnpm tsc --noEmit" },
    { name: "Format", command: "pnpm oxfmt --check", onFail: "pnpm oxfmt" },
    { name: "Lint", command: "pnpm oxlint" },
    { name: "Build", command: "pnpm build", optional: true }, // failure warns, no exit 1
  ],
});
```

- `command` is a raw shell string (no package-manager prefixing), OR a function
  (`() => void | Promise<void>`) run in-process that must throw/reject to fail.
- `onFail` is `string | (ctx) => void | Promise<void>`; prompted Yes/No before running.
- `optional: true` warns on failure but never fails the overall run.
- `timeout` (ms), `when` (`local` / `ci` / `agent`, an array or a function), `parallel` (top level: `true` or a number;
  per check: `true` to run with neighbors that have it too, `false` to run alone).
- The repo dogfoods itself via its own `greenly.config.ts`; that `import "greenly"` resolves through
  the package's own `exports` (Node self-referencing) after a build.
- `greenly.config.ts` stays minimal (only the `defineConfig` export). Custom function checks live in
  `scripts/` (e.g. `scripts/version.ts` exports `checkVersion`) and are imported into the config.

## Runner behavior (important details)

- Commands run via `spawn` with `stdio: ["inherit", "pipe", "pipe"]` - stdout is teed live and
  captured, **stderr is buffered and only printed on failure**. This
  is deliberate: it hides the package manager's own `$ <script>` echo (e.g. `$ vitest run`) which goes
  to stderr. Do not switch to full `"inherit"`. (stderr is also shown when it is what carries the warnings.) `FORCE_COLOR=1` is set for the child when greenly's
  own colors are on, since piping would otherwise drop them.
- One `warned` status (with a `reason`) covers "not clean, but not blocking": `optional` (an optional
  check failed) and `warnings` (exit 0, but the output matched `hasWarnings`, or a function called `warn()`). Shown as `WARNINGS` / `FAILED` per check, `N warned` + `Warned checks:`
  in the summary, never "All checks passed!". Exit 0 unless `--strict`. Opt out of detection per check
  with `ignoreWarnings: true`. Oxlint's compact output under AI agents comes from agent env vars
  (`CLAUDECODE`, `AI_AGENT`), not from the pipe.
- A fixer exiting 0 proves nothing: the check runs again, and only a pass makes it `fixed`.
- In a parallel run fixers wait until the group's other checks are done. `planGroups`
  splits the checks into parallel and one-by-one groups, in config order.
- Prompts need a TTY on stdin and stdout, and no agent.
- Captured stdout/stderr are `TailBuffer`s (last 1 MiB), so huge output can't grow memory.
- Output style mirrors the original `pr-checks.ts` (bold cyan banner, `> name`, `$ cmd`,
  `PASSED` / `FAILED`, separators, `Results:` summary), rendered with plain `console.log`.
- `@clack/prompts` is used **only** for the interactive Yes/No fix `confirm` (default yes).
- Non-interactive by default when `process.stdout.isTTY` is false (CI/agents never hang).
- `OutputMode`: `stream` (normal terminals, CI), `compact` (AI agent terminals unless `--verbose`: no live
  output, one line per passing check, the last `TAIL_LINES` of failing/warned output, log paths in the
  summary), `json` (only a JSON report on stdout, also for errors before the run), `silent` (JS API,
  stop hook).
- Every run saves output (stdout + stderr in arrival order, ANSI stripped) through `LogStore`, and `RunLock`
  decides which runs may overlap.

## CLI

`greenly` runs the checks. `greenly init` scaffolds a config interactively. `greenly logs` prints saved output.
`greenly stop-hook` answers Claude Code's Stop hook.
Flags: `-y` / `--yes` / `--fix` (auto-run fixers), `--no-fix` (report only), `--strict` (warned checks
exit 1), `--failed` (rerun failed/warned/not-run checks from the manifest), `--bail` (stop at the first
failure, rest are `not-run`), `--parallel[=n]` / `--no-parallel`, `--list`, `--json`, `--verbose`, `-nh`/`--no-hints`, `-v`/`--version`, `-h`/`--help`.
Positionals select checks by slug (`greenly oxlint tests`).
Unknown flags or check names are an error (exit 1), so typos never silently run the checks. Because
`init`, `logs` and `stop-hook` are subcommands, checks with those names can't be selected by name; the CLI prints a rename notice (`reservedChecks`).
In AI agent terminals (`isAgentEnv`) a usage box follows the summary; never in normal terminals or plain CI.
Its last line names `-nh` (`--no-hints`), which hides it, so an agent sees it once per session.

## Commands

```bash
pnpm build        # tsdown: ESM-only library (require() works via Node 22 require(esm)) + single-file ESM bin (dist/cli.js)
pnpm test         # vitest run
pnpm check        # dogfood greenly on itself (node dist/cli.js; needs a build first) - Run it directly to check all.
pnpm fmt          # oxfmt
pnpm lint         # oxlint
pnpm tsc --noEmit # typecheck
```

## Conventions

- **No em-dashes** anywhere (comments, output strings, README). Use commas/periods. `--flag` is fine.
- **Extensionless** relative imports (no `.ts` suffix); `allowImportingTsExtensions` is intentionally
  off - tsdown/rolldown/vitest resolve them.
- Exact-pinned dependency versions (pnpm `saveExact` in `pnpm-workspace.yaml`).
- Tooling mirrors the author's `ripen` / `countries` packages: tsdown, vitest, oxlint/oxfmt,
  `.npmrc` provenance, GitHub Actions (PR checks + version-diff publish).
- Runner tests silence `console.log` / `process.stderr.write` in `beforeEach` so the report stays clean.

## Publishing

Bump `version` in `package.json` and push to `main`. The `publish.yml` workflow gates on
version-vs-latest-tag, then builds, `npm publish --access public` (provenance via `id-token: write`),
tags, and creates a GitHub release.
