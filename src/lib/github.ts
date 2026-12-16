import { appendFileSync } from "node:fs";
import { formatDuration } from "./runner";
import type { CheckResult, RunResult } from "./runner";

/** Output lines of a failed check shown in its annotation. */
const ANNOTATION_LINES = 10;

/** Escape the text of a workflow command, which must stay on one line. */
function escapeData(text: string): string {
  return text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

function escapeProperty(text: string): string {
  return escapeData(text).replaceAll(":", "%3A").replaceAll(",", "%2C");
}

/** Start a collapsible part of the job log. Groups can't be nested. */
export function groupStart(title: string): string {
  return `::group::${escapeData(title)}`;
}

export const GROUP_END = "::endgroup::";

/** An error shown at the top of the run page, with the end of the check's output. */
export function failureAnnotation(result: CheckResult): string {
  const lines = (result.output ?? "").split("\n").slice(-ANNOTATION_LINES);
  const title = `${result.name} ${result.timedOut ? "timed out" : "failed"}`;
  const text = lines.join("\n").trim();
  return `::error title=${escapeProperty(title)}::${escapeData(text || `Command: ${result.command}`)}`;
}

function resultText(result: CheckResult): string {
  switch (result.status) {
    case "passed":
      return "✅ passed";
    case "fixed":
      return "🔧 fixed by its fixer";
    case "warned":
      return result.reason === "optional" ? "⚠️ failed (optional)" : "⚠️ warnings";
    case "failed":
      return result.timedOut ? "❌ timed out" : "❌ failed";
    default:
      return "➖ not run";
  }
}

/** Keep a name from being read as Markdown or HTML, or from ending its table cell. */
function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_[\]<>|#&]/g, "\\$&").replace(/\s+/g, " ");
}

/** The table shown on the run page. */
export function jobSummary(result: RunResult): string {
  const rows = result.results.map((r) => {
    const time = r.durationMs === undefined ? "" : formatDuration(r.durationMs);
    return `| ${escapeMarkdown(r.name)} | ${resultText(r)} | ${time} |`;
  });
  const skipped = result.skipped.map(escapeMarkdown).join(", ");
  return [
    `### ${escapeMarkdown(result.name)}`,
    "",
    "| Check | Result | Time |",
    "| --- | --- | --- |",
    ...rows,
    ...(skipped ? ["", `Skipped here: ${skipped}`] : []),
    "",
    "",
  ].join("\n");
}

/** Add the table to the job summary. Never breaks a run. */
export function writeJobSummary(result: RunResult, path: string | undefined): void {
  if (!path) return;
  try {
    appendFileSync(path, jobSummary(result));
  } catch {
    // Only a nicety: the log has the same results.
  }
}
