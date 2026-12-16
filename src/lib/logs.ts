import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { withGuard, writeAtomic } from "./guard";
import { checkSlug } from "./select";
import type { GreenlyCheck } from "./types";

/** Where a project's saved run lives (relative to the config folder). */
export const CACHE_DIR = join("node_modules", ".cache", "greenly");

/** `not-run`: skipped by `--bail`, or the run stopped before reaching it. */
export type LogStatus = "passed" | "fixed" | "failed" | "warned" | "not-run";

export type LogEntry = {
  name: string;
  slug: string;
  /** The shell command, or `name()` for a function command. */
  command: string;
  status: LogStatus;
  reason?: "warnings" | "optional";
  durationMs?: number;
  finishedAt?: string;
  /** Log file path, relative to the cache folder. */
  file: string;
  /** Output lines in the log file. */
  lines: number;
  /** Whether earlier output was dropped (only the last 1 MiB is kept). */
  truncated: boolean;
  /** Fingerprint of the project's files the check ran on. Unset outside git. */
  files?: string;
};

export type Manifest = {
  version: 1;
  /** When the last run (full or partial) started. */
  updatedAt: string;
  /** One entry per check, in config order. */
  checks: LogEntry[];
};

export type RecordInput = {
  status: LogStatus;
  reason?: "warnings" | "optional";
  durationMs: number;
  /** Output, already stripped of ANSI codes. */
  output: string;
  truncated: boolean;
  files?: string;
};

/** How this run's failures compare with each check's last result, by slug. */
export type RunDiff = { nowPassing: string[]; newlyFailing: string[]; stillFailing: string[] };

/** Checks the next `--failed` run should pick: failed, warned or not run. */
export function needsRerun(manifest: Manifest): string[] {
  return manifest.checks.filter((c) => c.status !== "passed" && c.status !== "fixed").map((c) => c.slug);
}

/** Number of lines in `text`, ignoring one trailing newline. */
export function countLines(text: string): number {
  if (text === "") return 0;
  return text.replace(/\r?\n$/, "").split(/\r?\n/).length;
}

/** "1 line", "12 lines". */
export function lineCount(n: number): string {
  return `${n} line${n === 1 ? "" : "s"}`;
}

/** Safe file name for a check's log. A replaced character adds a hash, so "a/b" and "a:b" don't share a file. */
export function logFileName(slug: string): string {
  const safe = slug.replace(/[^\p{L}\p{N}._-]/gu, "_");
  return safe === slug ? `${safe}.log` : `${safe}-${createHash("sha256").update(slug).digest("hex").slice(0, 6)}.log`;
}

/** Display form of a check's command. */
export function commandText(command: GreenlyCheck["command"]): string {
  if (typeof command === "string") return command;
  return command.name ? `${command.name}()` : "(function)";
}

function isManifest(value: unknown): value is Manifest {
  return (
    typeof value === "object" &&
    value !== null &&
    Reflect.get(value, "version") === 1 &&
    Array.isArray(Reflect.get(value, "checks"))
  );
}

/** Read the saved manifest, or `null` when there is none (or it is unreadable). */
export function readManifest(dir: string): Manifest | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, "last-run.json"), "utf8"));
    return isManifest(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Saves each check's last output to `<dir>/logs/<slug>.log` plus a
 * `last-run.json` manifest. Named runs can share the folder, so a run changes only
 * its own entries. Write errors are swallowed so logging never breaks a run.
 */
export class LogStore {
  /** This run's entries, by slug. */
  private readonly own = new Map<string, LogEntry>();
  /** Each check's entry from before this run, by slug. */
  private previous = new Map<string, LogEntry>();
  /** Every configured check, in manifest order. */
  private order: string[] = [];
  private updatedAt = "";

  /** `displayBase`: folder log paths are shown relative to (where greenly was started). */
  constructor(
    readonly dir: string,
    readonly displayBase: string = process.cwd(),
  ) {}

  /**
   * Start a run. A full run replaces every log; a partial run marks only the
   * `selected` checks as not run yet. Entries follow `all` (config order).
   */
  begin(all: GreenlyCheck[], selected: GreenlyCheck[], full: boolean): void {
    this.order = all.map((c) => checkSlug(c.name));
    this.updatedAt = new Date().toISOString();
    this.own.clear();
    this.previous = new Map((readManifest(this.dir)?.checks ?? []).map((e) => [e.slug, e]));
    for (const check of selected) {
      const slug = checkSlug(check.name);
      this.own.set(slug, {
        name: check.name,
        slug,
        command: commandText(check.command),
        status: "not-run",
        file: join("logs", logFileName(slug)),
        lines: 0,
        truncated: false,
      });
    }

    this.safely(() => {
      if (full) rmSync(join(this.dir, "logs"), { recursive: true, force: true });
      mkdirSync(join(this.dir, "logs"), { recursive: true });
      this.save([...this.own.values()], full);
    });
  }

  /** A check is about to run: drop its old log, which until now may belong to another run. */
  start(check: GreenlyCheck): void {
    const entry = this.own.get(checkSlug(check.name));
    if (!entry) return;
    this.safely(() => {
      rmSync(this.pathFor(entry.slug), { force: true });
      this.save([entry]);
    });
  }

  /** A check's result from before this run. */
  previousEntry(slug: string): LogEntry | undefined {
    return this.previous.get(slug);
  }

  /** Compare this run's results with the last ones. Checks without an earlier result are left out. */
  diff(results: readonly { slug: string; status: LogStatus }[]): RunDiff {
    const diff: RunDiff = { nowPassing: [], newlyFailing: [], stillFailing: [] };
    for (const { slug, status } of results) {
      const before = this.previous.get(slug)?.status;
      if (before === undefined || before === "not-run" || status === "not-run") continue;
      if (status === "failed") (before === "failed" ? diff.stillFailing : diff.newlyFailing).push(slug);
      else if (before === "failed") diff.nowPassing.push(slug);
    }
    return diff;
  }

  /** Absolute path of a check's log file. */
  pathFor(slug: string): string {
    return join(this.dir, "logs", logFileName(slug));
  }

  /** A log path as shown to the user. */
  display(path: string): string {
    return relative(this.displayBase, path).replaceAll("\\", "/");
  }

  /** Save a finished check's output and update the manifest. */
  record(check: GreenlyCheck, input: RecordInput): void {
    const slug = checkSlug(check.name);
    const entry = this.own.get(slug);
    if (!entry) return;
    Object.assign(entry, {
      status: input.status,
      reason: input.reason,
      durationMs: Math.round(input.durationMs),
      finishedAt: new Date().toISOString(),
      lines: countLines(input.output),
      truncated: input.truncated,
      files: input.files,
    });
    const header =
      `# greenly: ${check.name}, ${input.status}${input.reason ? ` (${input.reason})` : ""}, ` +
      `${entry.durationMs}ms, ${entry.finishedAt}\n# $ ${entry.command}\n` +
      (input.truncated ? "# [earlier output truncated, only the last 1 MiB is kept]\n" : "") +
      "\n";
    this.safely(() => {
      writeAtomic(this.pathFor(slug), header + input.output);
      this.save([entry]);
    });
  }

  /** Put `entries` in the saved manifest, keeping what other runs saved there unless `replace`. */
  private save(entries: LogEntry[], replace = false): void {
    withGuard(this.dir, () => {
      const saved = replace ? null : readManifest(this.dir);
      const bySlug = new Map((saved?.checks ?? []).map((e) => [e.slug, e]));
      for (const entry of entries) bySlug.set(entry.slug, entry);
      const checks = this.order.map((slug) => bySlug.get(slug)).filter((e) => e !== undefined);
      // ISO timestamps sort as text: keep the start of the most recent run.
      const updatedAt = saved && saved.updatedAt > this.updatedAt ? saved.updatedAt : this.updatedAt;
      const manifest: Manifest = { version: 1, updatedAt, checks };
      writeAtomic(join(this.dir, "last-run.json"), JSON.stringify(manifest, null, 2) + "\n");
    });
  }

  private safely(fn: () => void): void {
    try {
      fn();
    } catch {
      // Saving logs is best-effort (read-only node_modules, locked file, ...).
    }
  }
}
