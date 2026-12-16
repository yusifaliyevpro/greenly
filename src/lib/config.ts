import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createJiti } from "jiti";
import { CONFIG_EXTENSIONS } from "./constants";
import { checkSlug } from "./select";
import { withSuggestion } from "./suggest";
import type { GreenlyConfig } from "./types";
import { ENVIRONMENTS } from "./when";

/** Base name of the config file, without extension. */
const CONFIG_BASENAME = "greenly.config";

/** Thrown when no `greenly.config.*` file can be found. */
export class ConfigNotFoundError extends Error {
  constructor(public cwd: string) {
    super(
      `No ${CONFIG_BASENAME} file found in ${cwd} or its parent folders.\n` +
        `Create one, e.g. ${CONFIG_BASENAME}.ts:\n\n` +
        `  import { defineConfig } from "greenly";\n\n` +
        `  export default defineConfig({\n` +
        `    name: "MyProject",\n` +
        `    checks: [{ name: "TypeScript", command: "pnpm tsc --noEmit" }],\n` +
        `  });`,
    );
    this.name = "ConfigNotFoundError";
  }
}

/** Thrown when a config file is found but its contents are invalid. */
export class ConfigInvalidError extends Error {
  constructor(
    public configFile: string,
    detail: string,
  ) {
    super(`Invalid config in ${configFile}: ${detail}`);
    this.name = "ConfigInvalidError";
  }
}

/** Thrown when a config file can't be run (syntax error, missing import, or it throws). */
export class ConfigLoadError extends Error {
  constructor(
    public configFile: string,
    cause: unknown,
  ) {
    const message = cause instanceof Error ? cause.message || cause.name : String(cause);
    // Node appends the list of files that led to a missing import; the first line says enough.
    super(`Could not load ${configFile}: ${message.split("\nRequire stack:")[0].trim()}`, { cause });
    this.name = "ConfigLoadError";
  }
}

type Rule = { text: string; valid: (value: unknown) => boolean };
const STRING: Rule = { text: "a non-empty string", valid: (v) => typeof v === "string" && v.trim() !== "" };
const BOOLEAN: Rule = { text: "true or false", valid: (v) => typeof v === "boolean" };
const COMMAND: Rule = { text: "a string or a function", valid: (v) => STRING.valid(v) || typeof v === "function" };
const isPositive = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0;
const isEnvironment = (v: unknown) => ENVIRONMENTS.some((name) => name === v);

/** Every field of a check, and what it accepts. Kept in step with schema.json by a test. */
export const CHECK_FIELDS: Record<string, Rule> = {
  name: STRING,
  command: COMMAND,
  onFail: COMMAND,
  optional: BOOLEAN,
  ignoreWarnings: BOOLEAN,
  timeout: { text: "a positive number of milliseconds", valid: isPositive },
  when: {
    text: `${ENVIRONMENTS.map((e) => `"${e}"`).join(", ")}, a list of them, or a function`,
    valid: (v) =>
      typeof v === "function" || isEnvironment(v) || (Array.isArray(v) && v.length > 0 && v.every(isEnvironment)),
  },
  parallel: BOOLEAN,
};

/** Every top-level field besides `checks`, which is validated on its own. */
export const CONFIG_FIELDS: Record<string, Rule> = {
  $schema: STRING,
  name: STRING,
  parallel: { text: "true, false or a number of at least 1", valid: (v) => BOOLEAN.valid(v) || isPositive(v) },
};

/** Throw on a field with a wrong value; return the names greenly doesn't know. */
function validateFields(configFile: string, where: string, value: object, fields: Record<string, Rule>): string[] {
  const unknown: string[] = [];
  for (const [key, field] of Object.entries(value)) {
    const rule = Object.hasOwn(fields, key) ? fields[key] : undefined;
    if (!rule) unknown.push(`${where}${withSuggestion(key, Object.keys(fields))}`);
    else if (field !== undefined && !rule.valid(field)) {
      throw new ConfigInvalidError(configFile, `${where}${key} must be ${rule.text}`);
    }
  }
  return unknown;
}

/**
 * Validate a loaded config.
 *
 * @returns unknown fields (typos like `onfail`), which are ignored but worth a warning.
 * @throws {ConfigInvalidError} when the config is malformed.
 */
export function validateConfig(config: GreenlyConfig, configFile = "config"): string[] {
  if (!config || typeof config !== "object") {
    throw new ConfigInvalidError(configFile, "config must export an object");
  }
  const { checks, ...rest } = config;
  if (!Array.isArray(checks) || checks.length === 0) {
    throw new ConfigInvalidError(configFile, `"checks" must be a non-empty array`);
  }
  const unknown = validateFields(configFile, "", rest, CONFIG_FIELDS);
  const names = new Map<string, string>();
  for (const [i, check] of checks.entries()) {
    const validCommand = typeof check?.command === "string" || typeof check?.command === "function";
    if (!check || typeof check.name !== "string" || !validCommand) {
      throw new ConfigInvalidError(
        configFile,
        `checks[${i}] must have a string "name" and a string or function "command"`,
      );
    }
    unknown.push(...validateFields(configFile, `checks[${i}].`, check, CHECK_FIELDS));
    const slug = checkSlug(check.name);
    const same = names.get(slug);
    if (same !== undefined) {
      throw new ConfigInvalidError(
        configFile,
        `checks "${same}" and "${check.name}" have the same CLI name "${slug}". Give each check its own name`,
      );
    }
    names.set(slug, check.name);
  }
  return unknown;
}

/**
 * Find the nearest `greenly.config.*` file, looking in `cwd` and then each
 * parent folder (for monorepos), trying each supported extension in order.
 * Stops at the repository root (a folder with `.git`) or the filesystem root.
 * Returns the absolute path, or `undefined` if none exists.
 */
export function findConfigFile(cwd: string = process.cwd()): string | undefined {
  let dir = resolve(cwd);
  while (true) {
    for (const ext of CONFIG_EXTENSIONS) {
      const candidate = join(dir, `${CONFIG_BASENAME}.${ext}`);
      if (existsSync(candidate)) return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir || existsSync(join(dir, ".git"))) return undefined;
    dir = parent;
  }
}

/**
 * Load and validate the Greenly config from `cwd`.
 *
 * @throws {ConfigNotFoundError} when no config file exists.
 * @throws {ConfigLoadError} when the config file itself fails.
 * @throws {ConfigInvalidError} when the config is malformed.
 */
export async function loadGreenlyConfig(
  cwd: string = process.cwd(),
): Promise<{ config: GreenlyConfig; configFile: string; unknownFields: string[] }> {
  const configFile = findConfigFile(cwd);
  if (!configFile) throw new ConfigNotFoundError(cwd);

  // jiti runs .ts/.mts/.cts (and .js/.mjs/.cjs/.json) at runtime and resolves the
  // config's own `import "greenly"` through the installed package.
  const jiti = createJiti(pathToFileURL(join(dirname(configFile), "greenly.config")).href);
  let config: GreenlyConfig;
  try {
    config = await jiti.import<GreenlyConfig>(configFile, { default: true });
  } catch (error) {
    throw new ConfigLoadError(configFile, error);
  }
  const unknownFields = validateConfig(config, configFile);

  return { config: { ...config, name: config.name ?? defaultName(dirname(configFile)) }, configFile, unknownFields };
}

/** The package.json `name` in `dir`, falling back to the folder name. */
function defaultName(dir: string): string {
  try {
    const pkg: unknown = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    if (pkg && typeof pkg === "object" && "name" in pkg && typeof pkg.name === "string" && pkg.name) return pkg.name;
  } catch {
    // missing or unreadable package.json
  }
  return basename(dir);
}
