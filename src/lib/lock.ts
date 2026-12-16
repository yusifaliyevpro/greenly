import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTurn, setTimeout as sleep } from "node:timers/promises";
import { isAlive, withGuard, writeAtomic } from "./guard";
import { CLOCK_TOLERANCE_MS, killLiveChildren, killOrphan, processStartTime } from "./process-tree";

/** Live runs of a project, in arrival order. Read and written only inside `withGuard`. */
export const RUNS_FILE = "runs.json";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** A check being run, and its command's process (none for function checks). */
type RunningCheck = { slug: string; pid?: number; startedAt?: number };

type RunEntry = {
  id: string;
  pid: number;
  /** When the run joined: a process that started later only reuses its pid. */
  joinedAt: number;
  /** A run of every check, which never shares the project with another run. */
  full: boolean;
  running: RunningCheck[];
};

/** The run being waited for, and the check it is running. */
export type Holder = { pid: number; check?: string };

export type JoinOptions = {
  full: boolean;
  /** Called once when the run has to wait, and once per check it has to wait for. */
  onWait: (holder: Holder, waitingForCheck: boolean) => void;
  /** Started by a check of a run that is waiting for us, so don't wait for that run. */
  nested?: boolean;
  pollMs?: number;
};

/** Ids of this process's runs: an entry with our pid and another id is from a dead process. */
const ownIds = new Set<string>();

function isRunEntry(value: unknown): value is RunEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof Reflect.get(value, "id") === "string" &&
    typeof Reflect.get(value, "pid") === "number" &&
    typeof Reflect.get(value, "joinedAt") === "number" &&
    Array.isArray(Reflect.get(value, "running"))
  );
}

function isRunning(run: RunEntry): boolean {
  return run.pid === process.pid ? ownIds.has(run.id) : isAlive(run.pid);
}

/** Saved runs, with those of ended processes apart, and the file's text. */
function readRuns(path: string): { text: string; live: RunEntry[]; dead: RunEntry[] } {
  try {
    const text = readFileSync(path, "utf8");
    const parsed: unknown = JSON.parse(text);
    const runs = Array.isArray(parsed) ? parsed.filter(isRunEntry) : [];
    return { text, live: runs.filter(isRunning), dead: runs.filter((r) => !isRunning(r)) };
  } catch {
    return { text: "", live: [], dead: [] };
  }
}

/**
 * This run's place among the greenly runs of a project. A full run has the
 * project to itself; named runs go together and only take turns per check.
 * A held check always finishes without needing another one, so runs can't deadlock.
 */
export class RunLock {
  private readonly id = randomUUID();
  private readonly announced = new Set<string>();
  /** Runs whose process was (or is being) checked to be the one that joined, not a later one with its pid. */
  private readonly verified = new Set<string>();
  /** Commands left running by greenly processes that were killed. */
  private readonly orphans: RunningCheck[] = [];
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
        return options.nested ? undefined : earlier.find((r) => options.full || r.full);
      });
      await lock.killOrphans();
      if (!blocker) return lock;
      void lock.dropIfStale(blocker);
      if (!waited) options.onWait({ pid: blocker.pid, check: blocker.running[0]?.slug }, false);
      waited = true;
      await sleep(options.pollMs ?? 500);
    }
  }

  /**
   * Take the first of `slugs` that no other run is running, waiting only when
   * all of them are taken. `undefined` when `signal` is aborted.
   */
  async claim(slugs: readonly string[], signal?: AbortSignal): Promise<string | undefined> {
    // Lets a pending Ctrl+C end the process before another check starts.
    await nextTurn();
    while (true) {
      if (signal?.aborted) return undefined;
      const busy: { run: RunEntry; slug: string }[] = [];
      const claimed = this.update((runs) => {
        for (const slug of slugs) {
          const run = runs.find((r) => r.id !== this.id && r.running.some((c) => c.slug === slug));
          if (run) {
            busy.push({ run, slug });
            continue;
          }
          runs.find((r) => r.id === this.id)?.running.push({ slug });
          return slug;
        }
        return undefined;
      });
      await this.killOrphans();
      if (claimed !== undefined) return claimed;
      for (const { run, slug } of busy) {
        void this.dropIfStale(run);
        if (this.announced.has(slug)) continue;
        this.announced.add(slug);
        this.options.onWait({ pid: run.pid, check: slug }, true);
      }
      await sleep(this.options.pollMs ?? 500);
    }
  }

  /** Save a claimed check's process, so a later run can end it if greenly is killed. */
  started(slug: string, pid: number): void {
    this.update((runs) => {
      const check = runs.find((r) => r.id === this.id)?.running.find((c) => c.slug === slug);
      if (check) Object.assign(check, { pid, startedAt: Date.now() });
    });
  }

  /** A claimed check has finished: let other runs take it. */
  done(slug: string): void {
    this.update((runs) => {
      const own = runs.find((r) => r.id === this.id);
      if (own) own.running = own.running.filter((c) => c.slug !== slug);
    });
  }

  /**
   * Forget a run whose pid now belongs to an unrelated process. Asking the system
   * takes a while, so it goes on next to the waiting, once per run.
   */
  private async dropIfStale(run: RunEntry): Promise<void> {
    if (run.pid === process.pid || this.verified.has(run.id)) return;
    this.verified.add(run.id);
    const startedAt = await processStartTime(run.pid);
    if (startedAt === undefined || startedAt <= run.joinedAt + CLOCK_TOLERANCE_MS) return;
    this.orphans.push(...run.running);
    this.update((runs) => {
      const index = runs.findIndex((r) => r.id === run.id);
      if (index !== -1) runs.splice(index, 1);
    });
  }

  private async killOrphans(): Promise<void> {
    for (const { pid, startedAt } of this.orphans.splice(0)) {
      if (pid !== undefined && startedAt !== undefined) await killOrphan(pid, startedAt);
    }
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
    killLiveChildren();
    this.release();
    // Without our listener the signal ends the process as usual, unless a check handles it.
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  };

  /** Read the live runs, let `fn` change them, and save. */
  private update<T>(fn: (runs: RunEntry[]) => T): T {
    return withGuard(this.dir, () => {
      const path = join(this.dir, RUNS_FILE);
      const { text: before, live: runs, dead } = readRuns(path);
      this.orphans.push(...dead.flatMap((r) => r.running));
      // Adds a new run, and one whose entry was lost (e.g. node_modules was cleaned meanwhile).
      if (!this.released && !runs.some((r) => r.id === this.id)) {
        runs.push({ id: this.id, pid: process.pid, joinedAt: Date.now(), full: this.options.full, running: [] });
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
