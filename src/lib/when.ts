import { isAgentEnv } from "./agent";
import type { CheckEnvironment, EnvironmentInfo, GreenlyCheck } from "./types";

export const ENVIRONMENTS: readonly CheckEnvironment[] = ["local", "ci", "agent"];

/** Where greenly runs. An agent working inside CI is both `ci` and `agent`. */
export function detectEnvironment(env: NodeJS.ProcessEnv): EnvironmentInfo {
  const ci = Boolean(env.CI) && env.CI !== "false" && env.CI !== "0";
  const agent = isAgentEnv(env);
  return { ci, agent, local: !ci && !agent };
}

/** Whether a check's `when` lets it run here. */
export function runsIn(check: GreenlyCheck, info: EnvironmentInfo): boolean {
  if (check.when === undefined) return true;
  if (typeof check.when === "function") return check.when(info);
  const wanted = typeof check.when === "string" ? [check.when] : check.when;
  return wanted.some((name) => info[name]);
}

/** A check's `when` as text. */
export function whenText(check: GreenlyCheck): string {
  if (check.when === undefined) return "always";
  if (typeof check.when === "function") return "custom condition";
  return typeof check.when === "string" ? check.when : check.when.join(", ");
}

/** Split checks into those that run here and those that don't. */
export function splitByWhen(
  checks: readonly GreenlyCheck[],
  info: EnvironmentInfo,
): { active: GreenlyCheck[]; skipped: GreenlyCheck[] } {
  const active: GreenlyCheck[] = [];
  const skipped: GreenlyCheck[] = [];
  for (const check of checks) (runsIn(check, info) ? active : skipped).push(check);
  return { active, skipped };
}
