import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

/** Held only for the few milliseconds it takes to read and rewrite a shared file. */
export const GUARD_FILE = "guard";
const STALE_MS = 5000;
const POLL_MS = 5;
/** Windows reports these while another process is still deleting or scanning the file. */
const BUSY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const BUSY_RETRY_MS = 2000;

function errorCode(error: unknown): string | undefined {
  const code: unknown = typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
  return typeof code === "string" ? code : undefined;
}

/** Whether a process with this pid is running (EPERM means it exists but isn't ours). */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

/** Write via a temp file + rename, so a reader never sees a half-written file. */
export function writeAtomic(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content);
  try {
    renameSync(tmp, path);
  } catch {
    // Windows can refuse the rename while another process has the file open.
    writeFileSync(path, content);
    rmSync(tmp, { force: true });
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Create `path` with our pid. Returns the error code when that fails. */
function tryCreate(path: string): string | undefined {
  try {
    const fd = openSync(path, "wx");
    writeSync(fd, String(process.pid));
    closeSync(fd);
    return undefined;
  } catch (error) {
    return errorCode(error) ?? "UNKNOWN";
  }
}

function isOld(path: string): boolean {
  try {
    return Date.now() - statSync(path).mtimeMs > STALE_MS;
  } catch {
    return false;
  }
}

/** Old, or left by a dead process (our own pid means a past process had it: we never nest guards). */
function isStale(path: string): boolean {
  try {
    const pid = Number.parseInt(readFileSync(path, "utf8"), 10);
    if (pid > 0 && (pid === process.pid || !isAlive(pid))) return true;
  } catch {
    return false;
  }
  return isOld(path);
}

/** Remove a stale guard. The takeover file stops two processes from doing it at once and deleting a fresh guard. */
function removeStale(path: string): void {
  const takeover = `${path}.takeover`;
  if (tryCreate(takeover) !== undefined) {
    if (isOld(takeover)) rmSync(takeover, { force: true });
    return;
  }
  try {
    if (isStale(path)) rmSync(path, { force: true });
  } finally {
    rmSync(takeover, { force: true });
  }
}

/** Create the guard file, waiting for its current holder. `false` when the folder isn't writable. */
function enter(path: string): boolean {
  let busySince: number | undefined;
  while (true) {
    const code = tryCreate(path);
    if (code === undefined) return true;
    if (code === "EEXIST") {
      busySince = undefined;
      if (isStale(path)) removeStale(path);
    } else {
      if (process.platform !== "win32" || !BUSY_CODES.has(code)) return false;
      busySince ??= Date.now();
      if (Date.now() - busySince > BUSY_RETRY_MS) return false;
    }
    sleepSync(POLL_MS);
  }
}

/**
 * Run `fn` while no other greenly process is inside its own `withGuard(dir)`.
 * Synchronous and not reentrant. When `dir` can't be written, `fn` still runs.
 */
export function withGuard<T>(dir: string, fn: () => T): T {
  const path = join(dir, GUARD_FILE);
  let entered = false;
  try {
    mkdirSync(dir, { recursive: true });
    entered = enter(path);
  } catch {
    // Unwritable folder: go on without the guard.
  }
  try {
    return fn();
  } finally {
    if (entered) rmSync(path, { force: true, maxRetries: 10, retryDelay: 10 });
  }
}
