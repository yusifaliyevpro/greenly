import { colors } from "./colors";
import { commandText } from "./logs";
import { checkSlug } from "./select";
import type { EnvironmentInfo, GreenlyCheck } from "./types";
import { runsIn, whenText } from "./when";

/** `greenly --list`: the checks and what they would run, as text or JSON. */
export function listChecks(
  name: string,
  checks: GreenlyCheck[],
  options: { json: boolean; env: EnvironmentInfo; invocation: string },
): string {
  const rows = checks.map((check) => ({
    name: check.name,
    slug: checkSlug(check.name),
    command: commandText(check.command),
    fixable: check.onFail !== undefined,
    ...(typeof check.onFail === "string" ? { fix: check.onFail } : {}),
    optional: check.optional === true,
    ...(check.timeout === undefined ? {} : { timeout: check.timeout }),
    when: whenText(check),
    runsHere: runsIn(check, options.env),
    rerun: `${options.invocation} ${checkSlug(check.name)}`,
  }));
  if (options.json) return JSON.stringify({ name, checks: rows }, null, 2);

  const width = Math.max(...rows.map((r) => r.slug.length));
  return rows
    .map((r) => {
      const notes = [
        r.fixable ? `fix: ${r.fix ?? "fix function"}` : "",
        r.optional ? "optional" : "",
        r.when === "always" ? "" : `when: ${r.when}${r.runsHere ? "" : " (skipped here)"}`,
      ].filter(Boolean);
      const details = notes.length > 0 ? colors.dim(`  (${notes.join("; ")})`) : "";
      return `  ${colors.bold(r.slug.padEnd(width))}  ${r.command}${details}`;
    })
    .join("\n");
}
