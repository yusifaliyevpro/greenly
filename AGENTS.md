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
- `src/index.ts` - library entry. Re-exports `defineConfig` and the public types.
- `src/lib/types.ts` - `GreenlyConfig`, `GreenlyCheck`, `OnFailContext`, `OnFailFn` (JSDoc every field).
- `src/lib/define-config.ts` - `defineConfig` (identity, for inference).
- `src/lib/config.ts` - `loadGreenlyConfig` via `jiti` (zero-dep runtime TS loader); `findConfigFile`; `ConfigNotFoundError` / `ConfigInvalidError`.
- `src/lib/runner.ts` - `runChecks`: the sequential runner + banner + summary.
- `src/lib/args.ts` - `parseArgs` / `resolveMode` (pure, unit-tested).
- `src/lib/warnings.ts` - `hasWarnings`: detects warning markers in a passing command's output (pure, unit-tested).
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
  deletes a check's old log. `needsRerun` feeds `--failed`.
- `src/lib/show-logs.ts` - `greenly logs` (summary, named logs, `--failed`, `--json`). No `--tail` on purpose:
  agents pipe through their own shell tools.
- `src/lib/guard.ts` - `withGuard`: a `guard` file held for milliseconds around each read + rewrite of a shared
  cache file (synchronous, not reentrant, stale ones are taken over). Also `writeAtomic` and `isAlive`.
- `src/lib/lock.ts` - `RunLock`: `node_modules/.cache/greenly/runs.json` lists the live runs in arrival order with
  the check (slug) each is running. A full run waits for every earlier run and makes later ones wait; named runs
  (`--failed` too) go together and only take turns per check. `claim(slugs)` takes the first free check, so a busy
  one moves behind the free ones. A run holds one check at a time, so runs can't deadlock. Entries of dead pids
  are dropped; a run leaves the list at the end, on errors and on Ctrl+C.
- `src/lib/colors.ts` - tiny zero-dep ANSI helper (respects `NO_COLOR` / TTY).
- `src/lib/utils.ts` - package-manager helpers shared by `cli.ts` and `init.ts`: `PackageManager`,
  `detectPackageManager`, `detectLockfiles`, `installCommand` (the "install latest" / update command).
- `src/lib/version.ts` - version helpers: `compareVersions` / `isNewer` (pure), `fetchLatestVersion`
  and `checkForUpdate` (best-effort npm lookup that never throws, times out, and returns `null` on any
  failure so the CLI stays silent offline).
- `src/lib/init.ts` - `greenly init` scaffolder. Pure helpers (`buildChecks`, `renderConfig`,
  `withCheckScript`, `CHECK_PRESETS`, `greenlyLocation`, `declaredGreenlyVersion`, `shouldOfferInstall`)
  are unit-tested; `runInit` is the clack-driven orchestrator. `cli.ts` routes `argv[0] === "init"` to it.
  Each entry in `CHECK_PRESETS` is offered independently: a `detect(deps)` predicate gates it on the
  installed dependencies (usually a single dep via the `dep()` helper), so competing tools are never
  paired, only whichever is actually in package.json is shown. Presets without `detect` are always
  offered (e.g. Build). Add a new built-in check (expo-doctor, a custom doctor script) by appending an
  entry with its own `detect` and `build`. The install step is skipped when greenly is already a
  devDependency at the latest version (compared against the range declared in the root package.json,
  never node_modules); a prod-`dependencies` placement or an outdated/undeterminable version re-prompts.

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
- The repo dogfoods itself via its own `greenly.config.ts`; that `import "greenly"` resolves through
  the package's own `exports` (Node self-referencing) after a build.
- `greenly.config.ts` stays minimal (only the `defineConfig` export). Custom function checks live in
  `scripts/` (e.g. `scripts/version.ts` exports `checkVersion`) and are imported into the config.

## Runner behavior (important details)

- Commands run via `spawn` with `stdio: ["inherit", "pipe", "pipe"]` - stdout is teed live and
  captured, **stderr is buffered and only printed on failure**. This
  is deliberate: it hides the package manager's own `$ <script>` echo (e.g. `$ vitest run`) which goes
  to stderr. Do not switch to full `"inherit"`. `FORCE_COLOR=1` is set for the child when greenly's
  own colors are on, since piping would otherwise drop them.
- One `warned` status (with a `reason`) covers "not clean, but not blocking": `optional` (an optional
  check failed) and `warnings` (exit 0, but **stdout** matched `hasWarnings`; never stderr, which carries
  Node / package-manager warnings). Shown as `WARNINGS` / `FAILED` per check, `N warned` + `Warned checks:`
  in the summary, never "All checks passed!". Exit 0 unless `--strict`. Opt out of detection per check
  with `ignoreWarnings: true`. Oxlint's compact output under AI agents comes from agent env vars
  (`CLAUDECODE`, `AI_AGENT`), not from the pipe.
- Captured stdout/stderr are `TailBuffer`s (last 1 MiB), so huge output can't grow memory.
- Output style mirrors the original `pr-checks.ts` (bold cyan banner, `> name`, `$ cmd`,
  `PASSED` / `FAILED`, separators, `Results:` summary), rendered with plain `console.log`.
- `@clack/prompts` is used **only** for the interactive Yes/No fix `confirm` (default yes).
- Non-interactive by default when `process.stdout.isTTY` is false (CI/agents never hang).
- `OutputMode`: `stream` (normal terminals, CI), `compact` (AI agent terminals unless `--verbose`: no live
  output, one line per passing check, the last `TAIL_LINES` of failing/warned output, log paths in the
  summary), `json` (only a JSON report on stdout; fixers' output is captured, never printed).
- Every run saves output (stdout + stderr in arrival order, ANSI stripped) through `LogStore`, and `RunLock`
  decides which runs may overlap.

## CLI

`greenly` runs the checks. `greenly init` scaffolds a config interactively. `greenly logs` prints saved output.
Flags: `-y` / `--yes` / `--fix` (auto-run fixers), `--no-fix` (report only), `--strict` (warned checks
exit 1), `--failed` (rerun failed/warned/not-run checks from the manifest), `--bail` (stop at the first
failure, rest are `not-run`), `--json`, `--verbose`, `-nh`/`--no-hints`, `-v`/`--version`, `-h`/`--help`.
Positionals select checks by slug (`greenly oxlint tests`).
Unknown flags or check names are an error (exit 1), so typos never silently run the checks. Because
`init` and `logs` are subcommands, checks with those names can't be selected by name; the CLI prints a rename notice (`reservedChecks`).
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
tags, and creates a GitHub release. Current npm version is the `0.0.1` "Coming soon" placeholder.
