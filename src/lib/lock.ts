import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTurn, setTimeout as sleep } from "node:timers/promises";
import { isAlive, withGuard, writeAtomic } from "./guard";

/** Live runs of a project, in arrival order. Read and written only inside `withGuard`. */
export const RUNS_FILE = "runs.json";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

type RunEntry = {
  id: string;
  pid: number;
  /** A run of every check, which never shares the project with another run. */
  full: boolean;
  /** Slug of the check it is running now. */
  check?: string;
};

/** The run being waited for, and the check it is running. */
export type Holder = { pid: number; check?: string };

export type JoinOptions = {
  full: boolean;
  /** Called once when the run has to wait, and once per check it has to wait for. */
  onWait: (holder: Holder, waitingForCheck: boolean) => void;
  pollMs?: number;
};

/** Ids of this process's runs: an entry with our pid and another id is from a dead process. */
const ownIds = new Set<string>();

function isRunEntry(value: unknown): value is RunEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "id") === "string" &&
    typeof Reflect.get(value, "pid") === "number"
  );
}

function readRuns(path: string): RunEntry[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isRunEntry).filter((r) => (r.pid === process.pid ? ownIds.has(r.id) : isAlive(r.pid)));
  } catch {
    return [];
  }
}

/**
 * This run's place among the greenly runs of a project. A full run has the
 * project to itself; named runs go together and only take turns per check.
 * A run holds one check at a time, so two runs can never wait on each other.
 */
export class RunLock {
  private readonly id = randomUUID();
  private readonly announced = new Set<string>();
  private released = false;

  private constructor(
    private readonly dir: string,
    private readonly options: JoinOptions,
  ) {}

  /** Register a run, then wait for the earlier runs it can't share the project with. */
  static async join(dir: string, options: JoinOptions): Promise<RunLock> {
    const lock = new RunLock(dir, options);
    const { id } = lock;
    ownIds.add(id);
    process.once("exit", lock.release);
    for (const signal of SIGNALS) process.on(signal, lock.onSignal);

    let waited = false;
    while (true) {
      const blocker = lock.update((runs) => {
        const earlier = runs.slice(
          0,
          runs.findIndex((r) => r.id === id),
        );
        return earlier.find((r) => options.full || r.full);
      });
      if (!blocker) return lock;
      if (!waited) options.onWait({ pid: blocker.pid, check: blocker.check }, false);
      waited = true;
      await sleep(options.pollMs ?? 500);
    }
  }

  /** Take the first of `slugs` that no other run is running, waiting only when all of them are taken. */
  async claim(slugs: readonly string[]): Promise<string> {
    // Lets a pending Ctrl+C end the process before another check starts.
    await nextTurn();
    while (true) {
      const busy: Holder[] = [];
      const claimed = this.update((runs) => {
        for (const slug of slugs) {
          const holder = runs.find((r) => r.check === slug && r.id !== this.id);
          if (holder) {
            busy.push({ pid: holder.pid, check: slug });
            continue;
          }
          const own = runs.find((r) => r.id === this.id);
          if (own) own.check = slug;
          return slug;
        }
        return undefined;
      });
      if (claimed !== undefined) return claimed;
      for (const holder of busy) {
        if (holder.check === undefined || this.announced.has(holder.check)) continue;
        this.announced.add(holder.check);
        this.options.onWait(holder, true);
      }
      await sleep(this.options.pollMs ?? 500);
    }
  }

  /** The claimed check has finished: let other runs take it. */
  done(): void {
    this.update((runs) => {
      const own = runs.find((r) => r.id === this.id);
      if (own) delete own.check;
    });
  }

  /** Leave the project. Safe to call more than once. */
  readonly release = (): void => {
    if (this.released) return;
    this.released = true;
    process.off("exit", this.release);
    for (const signal of SIGNALS) process.off(signal, this.onSignal);
    this.update((runs) => {
      const index = runs.findIndex((r) => r.id === this.id);
      if (index !== -1) runs.splice(index, 1);
    });
    ownIds.delete(this.id);
  };

  private readonly onSignal = (signal: NodeJS.Signals): void => {
    this.release();
    // Without our listener the signal ends the process as usual, unless a check handles it.
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  };

  /** Read the live runs, let `fn` change them, and save. */
  private update<T>(fn: (runs: RunEntry[]) => T): T {
    return withGuard(this.dir, () => {
      const path = join(this.dir, RUNS_FILE);
      const runs = readRuns(path);
      const before = JSON.stringify(runs);
      // Adds a new run, and one whose entry was lost (e.g. node_modules was cleaned meanwhile).
      if (!this.released && !runs.some((r) => r.id === this.id)) {
        runs.push({ id: this.id, pid: process.pid, full: this.options.full });
      }
      const result = fn(runs);
      const after = JSON.stringify(runs);
      try {
        if (after !== before) writeAtomic(path, after);
      } catch {
        // Unwritable folder (read-only node_modules): run without waiting for anyone.
      }
      return result;
    });
  }
}
