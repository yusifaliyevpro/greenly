import { exec } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { cancel, confirm, intro, isCancel, log, multiselect, outro, select, spinner, text } from "@clack/prompts";
import type { CANCEL_SYMBOL } from "@clack/prompts";
import { AGENTS_FILE, SECTION_START, withAgentsSection, withStopHook } from "./agent-setup";
import type { InitArgs } from "./args";
import { colors } from "./colors";
import { CONFIG_EXTENSIONS } from "./constants";
import type { ConfigExt } from "./constants";
import { withSuggestion } from "./suggest";
import { detectLockfiles, detectPackageManager, installCommand } from "./utils";
import type { PackageManager } from "./utils";
import { fetchLatestVersion, isNewer } from "./version";

const execAsync = promisify(exec);

/** Narrow an unknown value to a plain object without an assertion. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

type PmContext = {
  /** Prefix to run a tool that may not be installed, downloading it if needed (e.g. "pnpx", "npx", "bunx"). */
  exec: string;
  /** Prefix to run a package.json script (e.g. "pnpm", "npm run"). */
  run: string;
  /** Prefix to run an installed binary. Not `run` for npm: `npm run <tool>` only finds scripts. */
  bin: string;
};

/** package.json scripts: name to command. */
export type Scripts = ReadonlyMap<string, string>;

/** What presets look at to decide whether they fit a project. */
export type ProjectInfo = {
  /** Installed dependency names (dependencies + devDependencies). */
  deps: ReadonlySet<string>;
  scripts: Scripts;
  /** Paths of Cargo.toml files, relative to the project ("Cargo.toml", "src-tauri/Cargo.toml"). */
  cargo: readonly string[];
};

/** Context passed to a preset when building its check command. */
type BuildContext = PmContext & ProjectInfo;

/** Tools that do the same job, so a script named "lint" may run any of them. */
const RIVALS = ["oxlint", "eslint", "biome", "stylelint", "oxfmt", "prettier", "vitest", "jest", "playwright"];

const mentions = (command: string, tool: string) => new RegExp(`(^|[^\\w@/-])${tool}(?![\\w-])`).test(command);

/** Whether a script can stand in for `tool`: it ends on its own, and doesn't run only other tools. */
export function scriptFits(command: string, tool: string): boolean {
  if (/no test specified/.test(command) || /--watch(?!=false|All=false)/.test(command)) return false;
  // Bare `vitest` starts watch mode in a terminal.
  if (tool === "vitest" && /(^|[^\w-])vitest(?!\s+(run|--run|related|list|bench))/.test(command)) {
    return /--run\b|--watch=false/.test(command);
  }
  return mentions(command, tool) || !RIVALS.some((rival) => mentions(command, rival));
}

/** If package.json already defines a matching script, run that (via the run prefix). */
function scriptCommand(ctx: BuildContext, candidates: readonly string[], tool: string): string | null {
  const found = candidates.find((name) => {
    const command = ctx.scripts.get(name);
    return command !== undefined && scriptFits(command, tool);
  });
  return found ? `${ctx.run} ${found}` : null;
}

export type GeneratedCheck = {
  name: string;
  command: string;
  onFail?: string;
};

/**
 * A selectable check preset and how to build its command for a package manager.
 *
 * To add a new built-in check (e.g. expo-doctor, a custom doctor script), append
 * an entry here. `detect` gates it on the project (usually on one dependency, via
 * `dep()`), so competing tools are offered only when they are really installed.
 */
export type CheckPreset = {
  value: string;
  label: string;
  /** Name for the merged check when two tools turn out to share one script. */
  group?: "Lint" | "Format" | "Tests";
  detect: (project: ProjectInfo) => boolean;
  build: (ctx: BuildContext) => GeneratedCheck;
};

/** A preset gated on a single dependency being present in package.json. */
const dep = (name: string) => (project: ProjectInfo) => project.deps.has(name);

export const CHECK_PRESETS: readonly CheckPreset[] = [
  {
    value: "typescript",
    label: "TypeScript (tsc)",
    detect: dep("typescript"),
    // Next.js sets `incremental: true` in tsconfig, so `tsc --noEmit` needs `--incremental false`.
    build: (c) => ({
      name: "TypeScript",
      command:
        scriptCommand(c, ["typecheck", "type-check"], "tsc") ??
        `${c.bin} tsc --noEmit${c.deps.has("next") ? " --incremental false" : ""}`,
    }),
  },
  // Formatters come before linters so a fix reformats before linting runs.
  {
    value: "oxfmt",
    label: "Oxfmt",
    group: "Format",
    detect: dep("oxfmt"),
    build: (c) => ({
      name: "Oxfmt",
      command: scriptCommand(c, ["fmt:check", "format:check"], "oxfmt") ?? `${c.bin} oxfmt --check`,
      onFail: scriptCommand(c, ["fmt", "format"], "oxfmt") ?? `${c.bin} oxfmt`,
    }),
  },
  {
    value: "prettier",
    label: "Prettier",
    group: "Format",
    detect: dep("prettier"),
    build: (c) => ({
      name: "Prettier",
      command: scriptCommand(c, ["fmt:check", "format:check"], "prettier") ?? `${c.bin} prettier --check .`,
      onFail: scriptCommand(c, ["fmt", "format"], "prettier") ?? `${c.bin} prettier --write .`,
    }),
  },
  {
    value: "biome",
    label: "Biome",
    detect: dep("@biomejs/biome"),
    build: (c) => ({ name: "Biome", command: `${c.bin} biome check`, onFail: `${c.bin} biome check --write` }),
  },
  {
    value: "oxlint",
    label: "Oxlint",
    group: "Lint",
    detect: dep("oxlint"),
    build: (c) => ({
      name: "Oxlint",
      command: scriptCommand(c, ["lint"], "oxlint") ?? `${c.bin} oxlint`,
    }),
  },
  {
    value: "eslint",
    label: "ESLint",
    group: "Lint",
    detect: dep("eslint"),
    build: (c) => ({
      name: "ESLint",
      command: scriptCommand(c, ["lint"], "eslint") ?? `${c.bin} eslint .`,
    }),
  },
  {
    value: "stylelint",
    label: "Stylelint",
    detect: dep("stylelint"),
    build: (c) => {
      const command = `${c.bin} stylelint "**/*.{css,scss}" --allow-empty-input`;
      return { name: "Stylelint", command, onFail: `${command} --fix` };
    },
  },
  {
    value: "knip",
    label: "Knip (unused files and dependencies)",
    detect: dep("knip"),
    build: (c) => ({ name: "Knip", command: `${c.bin} knip` }),
  },
  {
    value: "clippy",
    label: "Clippy (Rust)",
    detect: (project) => project.cargo.length > 0,
    build: (c) => {
      const manifest = c.cargo[0] ?? "Cargo.toml";
      const at = manifest === "Cargo.toml" ? "" : ` --manifest-path ${manifest}`;
      return { name: "Clippy", command: `cargo clippy${at} --all-targets` };
    },
  },
  {
    value: "vitest",
    label: "Tests (Vitest)",
    group: "Tests",
    detect: dep("vitest"),
    build: (c) => ({ name: "Tests", command: scriptCommand(c, ["test"], "vitest") ?? `${c.bin} vitest run` }),
  },
  {
    value: "jest",
    label: "Tests (Jest)",
    group: "Tests",
    detect: dep("jest"),
    build: (c) => ({ name: "Jest", command: scriptCommand(c, ["test"], "jest") ?? `${c.bin} jest` }),
  },
  {
    value: "playwright",
    label: "End-to-end tests (Playwright)",
    detect: dep("@playwright/test"),
    build: (c) => ({
      name: "Playwright",
      command: scriptCommand(c, ["test:e2e", "e2e"], "playwright") ?? `${c.bin} playwright test`,
    }),
  },
  {
    value: "expo-doctor",
    label: "Expo Doctor",
    detect: dep("expo"),
    build: (c) => ({
      name: "Expo Doctor",
      command: scriptCommand(c, ["doctor"], "expo-doctor") ?? `${c.exec} expo-doctor`,
    }),
  },
  {
    value: "build",
    label: "Build",
    detect: (project) => project.scripts.has("build"),
    build: (c) => ({ name: "Build", command: `${c.run} build` }),
  },
  {
    value: "react-doctor",
    label: "React Doctor",
    detect: dep("react"),
    build: (c) => ({
      name: "React Doctor",
      command: `${c.deps.has("react-doctor") ? c.bin : c.exec} react-doctor --verbose`,
    }),
  },
];

/** Map a package manager to its exec/run/bin prefixes. */
export function pmContext(pm: PackageManager): PmContext {
  switch (pm) {
    case "pnpm":
      return { exec: "pnpx", run: "pnpm", bin: "pnpm" };
    case "yarn":
      return { exec: "yarn dlx", run: "yarn", bin: "yarn" };
    case "bun":
      return { exec: "bunx", run: "bun run", bin: "bun run" };
    default:
      return { exec: "npx", run: "npm run", bin: "npx" };
  }
}

/** Build check objects for the selected preset ids, in catalog order. Presets that share one script become one check. */
export function buildChecks(
  selected: readonly string[],
  pm: PackageManager,
  project: Partial<ProjectInfo> = {},
): GeneratedCheck[] {
  const ctx: BuildContext = { ...pmContext(pm), ...projectInfo(project) };
  const checks: GeneratedCheck[] = [];
  for (const preset of CHECK_PRESETS.filter((p) => selected.includes(p.value))) {
    const check = preset.build(ctx);
    const same = checks.find((c) => c.command === check.command);
    if (!same) checks.push(check);
    else if (preset.group) same.name = preset.group;
  }
  return checks;
}

/** Fill in what isn't known about a project. */
function projectInfo(project: Partial<ProjectInfo>): ProjectInfo {
  return { deps: project.deps ?? new Set(), scripts: project.scripts ?? new Map(), cargo: project.cargo ?? [] };
}

/** Scripts declared in package.json. */
export function packageScripts(pkg: Record<string, unknown> | null): Map<string, string> {
  const scripts = new Map<string, string>();
  if (isRecord(pkg?.scripts)) {
    for (const [name, command] of Object.entries(pkg.scripts)) {
      if (typeof command === "string") scripts.set(name, command);
    }
  }
  return scripts;
}

/** The dependency record for a package.json field, or null if absent / not an object. */
function depRecord(pkg: Record<string, unknown> | null, field: string): Record<string, unknown> | null {
  const deps = pkg?.[field];
  return isRecord(deps) ? deps : null;
}

/** All dependency names declared in package.json (dependencies + devDependencies). */
export function installedDependencies(pkg: Record<string, unknown> | null): Set<string> {
  const names = new Set<string>();
  for (const field of ["dependencies", "devDependencies"]) {
    const deps = depRecord(pkg, field);
    if (deps) for (const key of Object.keys(deps)) names.add(key);
  }
  return names;
}

/** Where greenly is declared in package.json: a devDependency, a (prod) dependency, or absent. */
export type GreenlyLocation = "dev" | "prod" | "none";

/** Which dependency list greenly is declared in (devDependencies wins if it is in both). */
export function greenlyLocation(pkg: Record<string, unknown> | null): GreenlyLocation {
  const inField = (field: string) => {
    const deps = depRecord(pkg, field);
    return deps !== null && "greenly" in deps;
  };
  if (inField("devDependencies")) return "dev";
  if (inField("dependencies")) return "prod";
  return "none";
}

/** The greenly version range declared in the root package.json (devDependencies preferred), or null. */
export function declaredGreenlyVersion(pkg: Record<string, unknown> | null): string | null {
  for (const field of ["devDependencies", "dependencies"]) {
    const version = depRecord(pkg, field)?.greenly;
    if (typeof version === "string") return version;
  }
  return null;
}

/**
 * Whether `init` should offer to install greenly. It skips the install step
 * only when greenly is already a devDependency at the latest version (per the
 * version declared in the root package.json); a missing entry, a
 * prod-`dependencies` placement, or an outdated/undeterminable version all fall
 * through to offering it.
 */
export function shouldOfferInstall(opts: {
  location: GreenlyLocation;
  declaredVersion: string | null;
  latestVersion: string | null;
}): boolean {
  const { location, declaredVersion, latestVersion } = opts;
  if (location === "dev" && declaredVersion && latestVersion && !isNewer(latestVersion, declaredVersion)) {
    return false;
  }
  return true;
}

/** Presets that fit a project. Each is gated independently by its own `detect`. */
export function availablePresets(project: Partial<ProjectInfo>): CheckPreset[] {
  const info = projectInfo(project);
  return CHECK_PRESETS.filter((p) => p.detect(info));
}

/** The config file name for an extension. */
export function configFileName(ext: ConfigExt): string {
  return `greenly.config.${ext}`;
}

function renderCheck(check: GeneratedCheck): string {
  const parts = [`name: ${JSON.stringify(check.name)}`, `command: ${JSON.stringify(check.command)}`];
  if (check.onFail) parts.push(`onFail: ${JSON.stringify(check.onFail)}`);
  return `{ ${parts.join(", ")} }`;
}

/** Whether the given extension (and package.json type) should emit ESM syntax. */
function isEsm(ext: ConfigExt, isModule: boolean): boolean {
  if (ext === "ts" || ext === "mts" || ext === "mjs") return true;
  if (ext === "cts" || ext === "cjs") return false;
  return isModule; // .js follows package.json "type"
}

/** Render the config file contents for the chosen extension. */
export function renderConfig(opts: {
  name: string;
  checks: GeneratedCheck[];
  ext: ConfigExt;
  isModule: boolean;
}): string {
  const { name, checks, ext, isModule } = opts;

  if (ext === "json") {
    return `${JSON.stringify({ $schema: "./node_modules/greenly/schema.json", name, checks }, null, 2)}\n`;
  }

  const body = checks.map((c) => `    ${renderCheck(c)},`).join("\n");
  const object = `{\n  name: ${JSON.stringify(name)},\n  checks: [\n${body}\n  ],\n}`;

  if (isEsm(ext, isModule)) {
    return `import { defineConfig } from "greenly";\n\nexport default defineConfig(${object});\n`;
  }
  return `const { defineConfig } = require("greenly");\n\nmodule.exports = defineConfig(${object});\n`;
}

/** Return a copy of the package.json object with the check script set to "greenly". */
export function withCheckScript(pkg: Record<string, unknown>, scriptName: string): Record<string, unknown> {
  const scripts = isRecord(pkg.scripts) ? pkg.scripts : {};
  return { ...pkg, scripts: { ...scripts, [scriptName]: "greenly" } };
}

/** `source` (a package.json) re-written as `pkg`, keeping its indentation, line endings and final newline. */
export function formatLike(source: string, pkg: Record<string, unknown>): string {
  const indent = /^\s*\{\r?\n([ \t]+)/.exec(source)?.[1] ?? "  ";
  const body = JSON.stringify(pkg, null, indent) + (source === "" || /\n\s*$/.test(source) ? "\n" : "");
  return source.includes("\r\n") ? body.replaceAll("\n", "\r\n") : body;
}

// ── Orchestration ─────────────────────────────────────────────────

type PackageFile = { source: string; pkg: Record<string, unknown> };

function readPackageJson(path: string): PackageFile | null {
  if (!existsSync(path)) return null;
  try {
    const source = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
    const parsed: unknown = JSON.parse(source);
    if (isRecord(parsed)) return { source, pkg: parsed };
  } catch {
    // fall through
  }
  return null;
}

/** Stops `init` with exit code 1, after the reason was shown. */
class InitStopped extends Error {}

/** Stop if the user cancelled a prompt, so scripts can tell it from success. */
function ensure<T>(value: T | typeof CANCEL_SYMBOL): T {
  if (isCancel(value)) {
    cancel("init cancelled.");
    throw new InitStopped();
  }
  return value;
}

function stop(message: string): never {
  cancel(message);
  throw new InitStopped();
}

/** Config files already in `cwd`, whatever their extension. */
function existingConfigs(cwd: string): string[] {
  return CONFIG_EXTENSIONS.map(configFileName).filter((file) => existsSync(join(cwd, file)));
}

/** Add the greenly section to AGENTS.md. */
function addAgentsSection(cwd: string, pm: PackageManager, scripts: Scripts): void {
  const path = join(cwd, AGENTS_FILE);
  const script = [...scripts].find(([, command]) => command === "greenly")?.[0];
  const { run, bin } = pmContext(pm);
  // npm forwards flags and names to a script only after `--`.
  const command = script ? `${run} ${script}${pm === "npm" ? " --" : ""}` : `${bin} greenly`;
  const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
  writeFileSync(path, withAgentsSection(existing, command));
  log.success(`${existing.includes(SECTION_START) ? "Updated" : "Added"} the greenly section in ${AGENTS_FILE}`);
  if (existsSync(join(cwd, "CLAUDE.md"))) {
    log.info(`Claude Code reads CLAUDE.md instead of ${AGENTS_FILE} here. Add a line "@${AGENTS_FILE}" to it.`);
  }
}

/** Add the Stop hook to .claude/settings.json. */
function addStopHook(cwd: string): void {
  const path = join(cwd, ".claude", "settings.json");
  const source = existsSync(path) ? readFileSync(path, "utf8").replace(/^\uFEFF/, "") : "";
  let settings: unknown = {};
  try {
    if (source.trim()) settings = JSON.parse(source);
  } catch {
    settings = undefined;
  }
  const updated = isRecord(settings) ? withStopHook(settings) : undefined;
  if (!updated) stop(".claude/settings.json could not be read as JSON with a list of Stop hooks. It was not changed.");
  if (updated === settings) {
    log.info("The Stop hook is already in .claude/settings.json.");
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, formatLike(source, updated));
  log.success("Added the Stop hook to .claude/settings.json");
}

/** `greenly init`: scaffold a config, wire the script, install greenly. Returns the exit code. */
export async function runInit(args: InitArgs, cwd: string = process.cwd()): Promise<number> {
  try {
    await init(args, cwd);
    return 0;
  } catch (error) {
    if (error instanceof InitStopped) return 1;
    throw error;
  }
}

async function init(args: InitArgs, cwd: string): Promise<void> {
  const ask = !args.yes;
  const configs = existingConfigs(cwd);
  const pkgPath = join(cwd, "package.json");
  const pkgFile = readPackageJson(pkgPath);
  const pkg = pkgFile?.pkg ?? null;
  // `npx greenly init` in a pnpm project must still write pnpm commands, so the lockfile wins here.
  const lockfiles = detectLockfiles(cwd);
  const pm = detectPackageManager(lockfiles.length > 0 ? undefined : process.env.npm_config_user_agent, lockfiles);

  intro(colors.inverse(" greenly ") + colors.dim(" init "));

  if ((args.agents || args.stopHook) && configs.length > 0 && !args.force) {
    if (args.agents) addAgentsSection(cwd, pm, packageScripts(pkg));
    if (args.stopHook) addStopHook(cwd);
    outro(`Kept the existing ${configs[0]}.`);
    return;
  }
  if (ask && !(process.stdin.isTTY && process.stdout.isTTY)) {
    stop('greenly init asks questions and needs a terminal. Use "greenly init --yes" here (see --help).');
  }

  const project: ProjectInfo = {
    deps: installedDependencies(pkg),
    scripts: packageScripts(pkg),
    cargo: ["Cargo.toml", "src-tauri/Cargo.toml"].filter((file) => existsSync(join(cwd, file))),
  };
  const presets = availablePresets(project);
  const ids = CHECK_PRESETS.map((p) => p.value);
  for (const id of args.checks ?? []) {
    if (!ids.includes(id)) stop(`Unknown check: ${withSuggestion(id, ids)}. Available: ${ids.join(", ")}`);
  }
  if (!args.checks?.length && presets.length === 0) {
    stop("Found no known tool in this project. Write greenly.config.ts by hand, see https://npmjs.com/package/greenly");
  }
  const givenExt = CONFIG_EXTENSIONS.find((e) => e === args.ext);
  if (args.ext !== undefined && !givenExt) {
    stop(`Unknown config format: ${args.ext}. Available: ${CONFIG_EXTENSIONS.join(", ")}`);
  }
  if (!ask && configs.length > 0 && !args.force) {
    stop(`${configs.join(", ")} already exists. Use --force to replace it.`);
  }

  // Kick off the npm latest-version lookup now so it overlaps with the prompts.
  const latestPromise = args.install === undefined ? fetchLatestVersion("greenly") : Promise.resolve(null);
  const defaultName = typeof pkg?.name === "string" && pkg.name ? pkg.name : basename(cwd);

  let name = args.name ?? defaultName;
  if (ask && args.name === undefined) {
    name = ensure(
      await text({
        message: "Project name (shown in the banner)",
        initialValue: defaultName,
        validate: (value) => (value?.trim() ? undefined : "Please enter a project name"),
      }),
    );
  }

  let ext: ConfigExt = givenExt ?? "ts";
  if (ask && !givenExt) {
    ext = ensure(
      await select<ConfigExt>({
        message: "Config file format",
        options: CONFIG_EXTENSIONS.map((e) => ({ value: e, label: configFileName(e) })),
        initialValue: "ts",
      }),
    );
  }

  let scriptName = args.script ?? "check";
  if (ask && args.script === undefined) {
    scriptName = ensure(
      await text({
        message: "Script name to add to package.json",
        initialValue: "check",
        validate: (value) => (value?.trim() ? undefined : "Please enter a script name"),
      }),
    );
  }

  let selected = args.checks?.length ? args.checks : presets.map((p) => p.value);
  if (ask && !args.checks?.length) {
    selected = ensure(
      await multiselect({
        message: "Select the checks to include",
        options: presets.map((p) => ({ value: p.value, label: p.label })),
        required: true,
      }),
    );
  }

  let withAgents = args.agents;
  if (ask && !args.agents) {
    withAgents = ensure(
      await confirm({ message: `Add a short greenly section for AI agents to ${AGENTS_FILE}?`, initialValue: true }),
    );
  }

  // Offer to install unless greenly is already a devDependency at the latest version.
  const declaredVersion = declaredGreenlyVersion(pkg);
  const location = greenlyLocation(pkg);
  const latestVersion = await latestPromise;
  const alreadyLatest = args.install === undefined && !shouldOfferInstall({ location, declaredVersion, latestVersion });
  let doInstall = args.install ?? !alreadyLatest;
  if (ask && args.install === undefined && !alreadyLatest) {
    doInstall = ensure(await confirm({ message: `Install greenly now with ${pm}?`, initialValue: true }));
  }

  // Write the config file.
  const fileName = configFileName(ext);
  const filePath = join(cwd, fileName);
  if (ask && existsSync(filePath) && !args.force) {
    const overwrite = ensure(
      await confirm({ message: `${fileName} already exists. Overwrite it?`, initialValue: false }),
    );
    if (!overwrite) stop("Kept the existing config. Nothing changed.");
  }
  const checks = buildChecks(selected, pm, project);
  writeFileSync(filePath, renderConfig({ name, checks, ext, isModule: pkg?.type === "module" }));
  log.success(`Created ${colors.bold(fileName)} with ${checks.map((c) => c.name).join(", ")}`);
  const others = configs.filter((file) => file !== fileName);
  if (others.length > 0) log.warn(`${others.join(", ")} is also here. Delete the one you don't need.`);

  // Wire the package.json script.
  if (pkgFile) {
    const current = project.scripts.get(scriptName);
    let write = true;
    if (current !== undefined && current !== "greenly" && !args.force) {
      write = ask
        ? ensure(
            await confirm({
              message: `Script "${scriptName}" already runs "${current}". Overwrite with "greenly"?`,
              initialValue: false,
            }),
          )
        : false;
      if (!write) log.warn(`Kept the existing "${scriptName}" script (${current}).`);
    }
    if (write && current !== "greenly") {
      writeFileSync(pkgPath, formatLike(pkgFile.source, withCheckScript(pkgFile.pkg, scriptName)));
      log.success(`Added ${colors.bold(`"${scriptName}": "greenly"`)} to package.json`);
    }
  } else {
    log.warn("No package.json found, skipped adding the script.");
  }

  if (withAgents) addAgentsSection(cwd, pm, packageScripts(readPackageJson(pkgPath)?.pkg ?? null));
  if (args.stopHook) addStopHook(cwd);

  // Install greenly.
  if (doInstall) {
    const s = spinner();
    s.start(`Installing greenly with ${pm}`);
    try {
      await execAsync(installCommand(pm), { cwd });
      s.stop("Installed greenly");
    } catch {
      s.stop("Could not install greenly automatically");
      log.warn(`Run "${installCommand(pm)}" yourself.`);
    }
  } else if (alreadyLatest) {
    log.info(`greenly ${colors.bold(declaredVersion ?? "")} already a devDependency at latest, skipped install.`);
  } else {
    log.info(`Skipped install. Run "${installCommand(pm)}" when ready.`);
  }

  const runCmd = `${pmContext(pm).run} ${scriptName}`;
  outro(`Done. Run ${colors.bold(runCmd)} to run your checks.`);
}
