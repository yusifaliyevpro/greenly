import { spawn } from "node:child_process";
import { format, stripVTControlCharacters } from "node:util";
import { captureOutput, writeThrough } from "./capture";
import type { OutputSink } from "./capture";
import { colorsEnabled } from "./colors";
import { killTree, trackChild, untrackChild } from "./process-tree";
import { TailBuffer } from "./tail";
import type { CommandFn } from "./types";

/** After a kill, how long to wait for the output streams to close before giving up on them. */
const CLOSE_GRACE_MS = 3000;

export type CommandResult = {
  ok: boolean;
  /** Captured stdout, scanned for warnings. */
  stdout: string;
  /** Captured stderr (pnpm's own `$ script` echo and error output live here). */
  stderr: string;
  /** stdout and stderr in arrival order, without ANSI codes: what gets saved. */
  log: string;
  /** Whether `log` lost earlier output to the size cap. */
  truncated: boolean;
  /** A function command called `ctx.warn()`. */
  warned?: boolean;
  timedOut?: boolean;
  /** Stopped by `signal` before it finished. */
  aborted?: boolean;
  /** The value thrown by the command, forwarded to an `onFail` fixer. Unset on success. */
  error?: unknown;
};

export type ExecOptions = {
  /** Also print stdout as it arrives. */
  live?: boolean;
  /** Give the command the terminal itself; its output can't be captured then. */
  passthrough?: boolean;
  /** Let the command read the terminal's stdin. */
  stdin?: boolean;
  cwd?: string;
  env?: Record<string, string>;
  /** Milliseconds. */
  timeout?: number;
  signal?: AbortSignal;
  onSpawn?: (pid: number) => void;
};

/** "30s", "1.5s", "2m 5s" for a configured timeout. */
function timeoutText(ms: number): string {
  if (ms < 60_000) return `${Number((ms / 1000).toFixed(1))}s`;
  const s = Math.round(ms / 1000);
  return s % 60 === 0 ? `${s / 60}m` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** `text` with `line` added on a line of its own. */
function withLine(text: string, line: string): string {
  return text + (text === "" || text.endsWith("\n") ? "" : "\n") + line;
}

/** Readable string for an unknown value, JSON-encoding plain objects. */
function describeUnknown(value: unknown): string {
  if (value instanceof Error) return value.message || value.name;
  if (typeof value === "string") return value;
  if (typeof value === "object" && value !== null) {
    try {
      return JSON.stringify(value);
    } catch {
      return "[object]";
    }
  }
  return String(value);
}

/**
 * Format a value thrown by a function command as its message (plus cause),
 * without the stack trace. Rejections and non-Error throws are handled too.
 */
export function formatThrown(error: unknown): string {
  if (error instanceof Error) {
    let message = error.message || error.name;
    if (error.cause !== undefined) message += `\nCause: ${describeUnknown(error.cause)}`;
    return message;
  }
  return describeUnknown(error);
}

/**
 * Run a shell command. stdout is captured (and streamed when `live`); stderr is
 * only captured, so the package manager's `$ <script>` echo stays hidden.
 */
export function runShell(command: string, options: ExecOptions = {}): Promise<CommandResult> {
  const { live = false, passthrough = false, stdin = true, cwd, timeout, signal } = options;
  return new Promise((resolve) => {
    // Piping stdout would drop the child's colors, so keep them when we're on a TTY.
    const env = { ...process.env, ...options.env };
    if (colorsEnabled && env.FORCE_COLOR === undefined) env.FORCE_COLOR = "1";

    const output = passthrough ? "inherit" : "pipe";
    const child = spawn(command, { shell: true, stdio: [stdin ? "inherit" : "ignore", output, output], env, cwd });
    const stdout = new TailBuffer();
    const stderr = new TailBuffer();
    const combined = new TailBuffer();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (live) process.stdout.write(chunk);
      stdout.push(chunk);
      combined.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr.push(chunk);
      combined.push(chunk);
    });

    let timedOut = false;
    let aborted = false;
    let settled = false;
    let giveUp: NodeJS.Timeout | undefined;
    const stop = () => {
      if (child.pid !== undefined) killTree(child.pid);
      // A detached grandchild can hold the pipes open, and "close" would never come.
      giveUp = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(null, "SIGTERM");
      }, CLOSE_GRACE_MS);
    };
    const onAbort = () => {
      aborted = true;
      stop();
    };
    const timer = timeout
      ? setTimeout(() => {
          timedOut = true;
          stop();
        }, timeout)
      : undefined;

    const settle = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(giveUp);
      signal?.removeEventListener("abort", onAbort);
      if (child.pid !== undefined) untrackChild(child.pid);
      resolve(result);
    };
    const finish = (code: number | null, killedBy: NodeJS.Signals | null) => {
      const out = stdout.toString();
      let err = (stderr.truncated ? "[earlier stderr truncated]\n" : "") + stderr.toString();
      let log = stripVTControlCharacters(combined.toString());
      const { truncated } = combined;
      if (code === 0 && !timedOut && !aborted) {
        settle({ ok: true, stdout: out, stderr: err, log, truncated });
        return;
      }
      if (timedOut && timeout) {
        const note = `Timed out after ${timeoutText(timeout)}.\n`;
        err = withLine(err, note);
        log = withLine(log, note);
      }
      const reason = timedOut ? "a timeout" : killedBy ? `signal ${killedBy}` : `exit code ${code}`;
      const error = Object.assign(new Error(`Command failed with ${reason}: ${command}`), {
        status: code,
        signal: killedBy,
        stdout: out,
        stderr: err,
      });
      settle({ ok: false, stdout: out, stderr: err, log, truncated, timedOut, aborted, error });
    };

    if (child.pid !== undefined) {
      trackChild(child.pid);
      options.onSpawn?.(child.pid);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.on("error", (error) =>
      settle({ ok: false, stdout: "", stderr: error.message, log: `${error.message}\n`, truncated: false, error }),
    );
    child.on("close", finish);
  });
}

/** Collect what `fn` prints, also showing it when `live`. */
export async function runCaptured(
  fn: (print: (text: string) => void) => void | Promise<void>,
  live: boolean,
): Promise<CommandResult> {
  const stdout = new TailBuffer();
  const combined = new TailBuffer();
  const sink: OutputSink = (chunk, stream) => {
    if (live) writeThrough(chunk, stream);
    if (stream === "stdout") stdout.push(chunk);
    combined.push(chunk);
  };
  const done = () => ({
    stdout: stdout.toString(),
    log: stripVTControlCharacters(combined.toString()),
    truncated: combined.truncated,
  });
  try {
    await captureOutput(sink, () => fn((text) => sink(Buffer.from(text), "stdout")));
    return { ok: true, stderr: "", ...done() };
  } catch (error) {
    const message = formatThrown(error);
    combined.push(Buffer.from(`${message}\n`));
    return { ok: false, stderr: message, ...done(), error };
  }
}

/** Run a function command in-process. It fails only if it throws, times out or is aborted. */
export async function runFunction(command: CommandFn, options: ExecOptions = {}): Promise<CommandResult> {
  const { live = false, timeout, signal } = options;
  const controller = new AbortController();
  let timedOut = false;
  let warned = false;
  let timer: NodeJS.Timeout | undefined;
  const stop = (reason: string) => controller.abort(new Error(reason));
  const onAbort = () => stop("Stopped.");
  // A function can't be killed, so stop waiting for it when it is aborted.
  const stopped = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
  });
  stopped.catch(() => {});
  if (timeout) {
    timer = setTimeout(() => {
      timedOut = true;
      stop(`Timed out after ${timeoutText(timeout)}.`);
    }, timeout);
  }
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();

  const result = await runCaptured(async (print) => {
    const work = async () =>
      command({
        log: (...args) => print(`${format(...args)}\n`),
        warn: (...args) => {
          warned = true;
          print(`warning: ${format(...args)}\n`);
        },
        signal: controller.signal,
      });
    await Promise.race([work(), stopped]);
  }, live);
  clearTimeout(timer);
  signal?.removeEventListener("abort", onAbort);
  return { ...result, warned, timedOut, aborted: !result.ok && !timedOut && signal?.aborted === true };
}
