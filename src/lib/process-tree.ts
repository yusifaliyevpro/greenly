import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { isAlive } from "./guard";

const execFileAsync = promisify(execFile);
/** Allowed difference between our clock and the system's process start times. */
export const CLOCK_TOLERANCE_MS = 5000;
/** How long a process gets to react to SIGTERM before it is killed. */
const KILL_GRACE_MS = 2000;

/** `root` and all its descendants, from `ps -o pid=,ppid=` output. */
export function descendants(root: number, psOutput: string): number[] {
  const children = new Map<number, number[]>();
  for (const line of psOutput.trim().split("\n")) {
    const [pid, parent] = line.trim().split(/\s+/).map(Number);
    children.set(parent, [...(children.get(parent) ?? []), pid]);
  }
  const tree = [root];
  for (const pid of tree) tree.push(...(children.get(pid) ?? []));
  return tree;
}

function signalAll(pids: readonly number[], signal: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

/** End a process and everything it started. Killing only a shell leaves the real command running. */
export function killTree(pid: number): void {
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {
      // Already gone.
    }
    return;
  }
  let pids = [pid];
  try {
    pids = descendants(pid, execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }));
  } catch {
    // No usable `ps`: end at least the process itself.
  }
  signalAll(pids, "SIGTERM");
  setTimeout(() => signalAll(pids.filter(isAlive), "SIGKILL"), KILL_GRACE_MS).unref();
}

/** Commands greenly is running now. */
const liveChildren = new Set<number>();

export function trackChild(pid: number): void {
  liveChildren.add(pid);
}

export function untrackChild(pid: number): void {
  liveChildren.delete(pid);
}

/** End every running command, when greenly itself is being stopped. */
export function killLiveChildren(): void {
  for (const pid of liveChildren) killTree(pid);
  liveChildren.clear();
}

/** When a process started (ms since epoch), or `undefined` when the system can't tell. */
export async function processStartTime(pid: number): Promise<number | undefined> {
  try {
    if (process.platform === "linux") {
      // Field 22, in clock ticks since boot. The command name (field 2) may contain spaces.
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
      const boot = Number(/^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1]);
      return validTime((boot + ticks / 100) * 1000);
    }
    const [file, args] =
      process.platform === "win32"
        ? [
            "powershell.exe",
            [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate.ToUniversalTime().ToString('o')`,
            ],
          ]
        : ["ps", ["-o", "lstart=", "-p", String(pid)]];
    const { stdout } = await execFileAsync(file, args, {
      timeout: 10_000,
      windowsHide: true,
      env: { ...process.env, LC_ALL: "C" },
    });
    return validTime(Date.parse(stdout.trim()));
  } catch {
    return undefined;
  }
}

/**
 * End a command whose greenly was killed. `startedAt` proves that the pid is still the same process.
 * Windows ends the shell together with greenly but not the command in it, so there the shell's
 * children are looked up, limited to those started right away in case the pid was used again.
 */
export async function killOrphan(pid: number, startedAt: number): Promise<void> {
  if (isAlive(pid)) {
    const actual = await processStartTime(pid);
    if (actual !== undefined && Math.abs(actual - startedAt) <= CLOCK_TOLERANCE_MS) killTree(pid);
    return;
  }
  if (process.platform !== "win32") return;
  try {
    const query = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" | ForEach-Object { "$($_.ProcessId) $($_.CreationDate.ToUniversalTime().ToString('o'))" }`;
    const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", query], {
      timeout: 10_000,
      windowsHide: true,
    });
    for (const line of stdout.trim().split(/\r?\n/)) {
      const [child, created] = line.split(" ");
      if (created && Math.abs(Date.parse(created) - startedAt) <= CLOCK_TOLERANCE_MS) killTree(Number(child));
    }
  } catch {
    // Best effort: the command then simply runs to its end.
  }
}

function validTime(ms: number): number | undefined {
  return Number.isFinite(ms) ? ms : undefined;
}
