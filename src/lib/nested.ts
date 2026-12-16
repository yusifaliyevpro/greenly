/** Tells a greenly started by a check which checks are already running above it. */
const ENV_KEY = "GREENLY_PARENT_CHECKS";

type ParentCheck = { project: string; check: string };

function isParentCheck(value: unknown): value is ParentCheck {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "project") === "string" &&
    typeof Reflect.get(value, "check") === "string"
  );
}

function readParents(env: NodeJS.ProcessEnv): ParentCheck[] {
  try {
    const parsed: unknown = JSON.parse(env[ENV_KEY] ?? "[]");
    return Array.isArray(parsed) ? parsed.filter(isParentCheck) : [];
  } catch {
    return [];
  }
}

/** Whether a check of any project started this greenly. */
export function isNested(env: NodeJS.ProcessEnv): boolean {
  return readParents(env).length > 0;
}

/** Slugs of this project's checks that (indirectly) started this greenly. */
export function parentChecks(env: NodeJS.ProcessEnv, project: string): string[] {
  return readParents(env)
    .filter((p) => p.project === project)
    .map((p) => p.check);
}

/** Env vars for a check's command, so a greenly inside it doesn't wait for this one. */
export function nestedEnv(env: NodeJS.ProcessEnv, project: string, check: string): Record<string, string> {
  return { [ENV_KEY]: JSON.stringify([...readParents(env), { project, check }]) };
}
