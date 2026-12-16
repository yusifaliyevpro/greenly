import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GUARD_FILE, isAlive, withGuard } from "../src/lib/guard";
import { RUNS_FILE, RunLock } from "../src/lib/lock";
import type { Holder, JoinOptions } from "../src/lib/lock";

let dir: string;
let open: RunLock[];

const noWait = () => {};
const pause = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const onWaitMock = () => vi.fn<(holder: Holder, waitingForCheck: boolean) => void>();

async function joinRun(full: boolean, onWait: JoinOptions["onWait"] = noWait): Promise<RunLock> {
  const lock = await RunLock.join(dir, { full, onWait, pollMs: 10 });
  open.push(lock);
  return lock;
}

/** Whether `promise` has settled after a few polls. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  return Promise.race([promise.then(() => true), pause().then(() => false)]);
}

/** Run `slugs` like the runner does. Returns the order they ran in. */
async function runAll(slugs: string[]): Promise<string[]> {
  const lock = await joinRun(false);
  const pending = [...slugs];
  const order: string[] = [];
  while (pending.length > 0) {
    const slug = (await lock.claim(pending)) ?? "";
    pending.splice(pending.indexOf(slug), 1);
    order.push(slug);
    await pause(5);
    lock.done(slug);
  }
  lock.release();
  return order;
}

function writeRuns(runs: object[]): void {
  writeFileSync(join(dir, RUNS_FILE), JSON.stringify(runs));
}

/** A run entry as another process saves it. */
const saved = (id: string, pid: number, full: boolean, joinedAt = Date.now()) => ({
  id,
  pid,
  joinedAt,
  full,
  running: [{ slug: "typescript" }],
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "greenly-lock-"));
  open = [];
});
afterEach(() => {
  for (const lock of open) lock.release();
  rmSync(dir, { recursive: true, force: true });
});

describe("named runs", () => {
  it("don't wait for each other when they share no check", async () => {
    const onWait = onWaitMock();
    const js = await joinRun(false, onWait);
    const rust = await joinRun(false, onWait);
    expect(await js.claim(["typescript", "oxlint"])).toBe("typescript");
    expect(await rust.claim(["rustfmt", "clippy"])).toBe("rustfmt");
    expect(onWait).not.toHaveBeenCalled();
  });

  it("run their free checks first, then wait only for the shared one", async () => {
    const onWait = onWaitMock();
    const first = await joinRun(false);
    const second = await joinRun(false, onWait);
    await first.claim(["typescript"]);

    expect(await second.claim(["typescript", "oxlint"])).toBe("oxlint");
    second.done("oxlint");
    expect(onWait).not.toHaveBeenCalled();

    const shared = second.claim(["typescript"]);
    expect(await settled(shared)).toBe(false);
    expect(onWait).toHaveBeenCalledExactlyOnceWith({ pid: process.pid, check: "typescript" }, true);

    // Released by the other run's check ending, not by that run ending.
    first.done("typescript");
    expect(await shared).toBe("typescript");
    expect(await first.claim(["tests"])).toBe("tests");
  });

  it("never deadlock when they take shared checks in opposite order", async () => {
    const orders = await Promise.all([runAll(["a", "b"]), runAll(["b", "a"]), runAll(["a", "b"])]);
    for (const order of orders) expect(order.toSorted()).toEqual(["a", "b"]);
  });
});

describe("full runs", () => {
  it.each([
    ["full", "full", true, true],
    ["full", "named", true, false],
    ["named", "full", false, true],
  ])("a %s run makes a %s run wait for all of it", async (_a, _b, firstFull, secondFull) => {
    const onWait = onWaitMock();
    const first = await joinRun(firstFull);
    await first.claim(["typescript"]);
    const second = joinRun(secondFull, onWait);
    expect(await settled(second)).toBe(false);
    expect(onWait).toHaveBeenCalledExactlyOnceWith({ pid: process.pid, check: "typescript" }, false);

    first.done("typescript");
    expect(await settled(second)).toBe(false);
    first.release();
    await second;
  });

  it("isn't overtaken by named runs that arrive while it waits", async () => {
    const first = await joinRun(false);
    const full = joinRun(true);
    await pause(20);
    const late = joinRun(false);
    expect(await settled(late)).toBe(false);
    first.release();
    const fullLock = await full;
    expect(await settled(late)).toBe(false);
    fullLock.release();
    await late;
  });
});

describe("stale locks and release", () => {
  it("ignores and drops runs left by dead processes", async () => {
    writeRuns([
      saved("dead-full", 999999999, true),
      saved("dead-named", 999999998, false),
      // Our own pid, but from an earlier process that had the same one.
      saved("reused", process.pid, true),
    ]);
    const onWait = onWaitMock();
    const lock = await joinRun(false, onWait);
    expect(await lock.claim(["typescript"])).toBe("typescript");
    expect(onWait).not.toHaveBeenCalled();
    expect(readFileSync(join(dir, RUNS_FILE), "utf8")).not.toContain("dead");
  });

  it("waits for a live process", async () => {
    writeRuns([saved("other", process.ppid, false)]);
    const onWait = onWaitMock();
    const lock = await joinRun(false, onWait);
    const claim = lock.claim(["typescript"]);
    expect(await settled(claim)).toBe(false);
    expect(onWait).toHaveBeenCalledWith({ pid: process.ppid, check: "typescript" }, true);
    writeRuns([]);
    await claim;
  }, 20_000);

  it("doesn't wait for an unrelated process that got the pid of a killed run", async () => {
    // Our parent process started long after this run joined, so it can't be that run.
    writeRuns([saved("killed", process.ppid, true, Date.parse("2001-01-01"))]);
    const lock = await joinRun(true);
    expect(await lock.claim(["typescript"])).toBe("typescript");
  }, 20_000);

  it("ends a command left running by a killed run", async () => {
    const orphan = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const ended = new Promise((r) => orphan.on("close", r));
    const running = [{ slug: "typescript", pid: orphan.pid, startedAt: Date.now() }];
    writeRuns([{ ...saved("killed", 999999999, false), running }]);
    await joinRun(false);
    await ended;
    expect(isAlive(orphan.pid ?? 0)).toBe(false);
  }, 20_000);

  it("leaves a process alone that only reuses the command's pid", async () => {
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const running = [{ slug: "typescript", pid: other.pid, startedAt: Date.parse("2001-01-01") }];
    writeRuns([{ ...saved("killed", 999999999, false), running }]);
    await joinRun(false);
    expect(isAlive(other.pid ?? 0)).toBe(true);
    other.kill();
  }, 20_000);

  it("a nested run doesn't wait for the full run that started it", async () => {
    const parent = await joinRun(true);
    await parent.claim(["tests"]);
    const nested = await RunLock.join(dir, { full: false, onWait: noWait, nested: true });
    open.push(nested);
    expect(await nested.claim(["oxlint"])).toBe("oxlint");
  });

  it("stops waiting for a check when aborted", async () => {
    const first = await joinRun(false);
    await first.claim(["tests"]);
    const second = await joinRun(false);
    const controller = new AbortController();
    const claim = second.claim(["tests"], controller.signal);
    controller.abort();
    expect(await claim).toBeUndefined();
  });

  it("survives a broken runs file", async () => {
    writeFileSync(join(dir, RUNS_FILE), "{not json");
    const lock = await joinRun(true);
    expect(await lock.claim(["a"])).toBe("a");
  });

  it("registers again when the runs file was deleted during the run", async () => {
    const lock = await joinRun(true);
    rmSync(join(dir, RUNS_FILE));
    await lock.claim(["a"]);
    const second = joinRun(true);
    expect(await settled(second)).toBe(false);
    lock.release();
    await second;
  });

  it("release frees the run and its check, and stops listening", async () => {
    const before = process.listenerCount("SIGINT");
    const lock = await joinRun(true);
    await lock.claim(["a"]);
    expect(process.listenerCount("SIGINT")).toBe(before + 1);
    lock.release();
    lock.release();
    expect(process.listenerCount("SIGINT")).toBe(before);
    expect(JSON.parse(readFileSync(join(dir, RUNS_FILE), "utf8"))).toEqual([]);
  });

  it("releases on Ctrl+C, then lets the signal end the process", async () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    const lock = await joinRun(true);
    await lock.claim(["a"]);
    process.emit("SIGINT", "SIGINT");
    const calls = [...kill.mock.calls];
    kill.mockRestore();
    expect(calls).toEqual([[process.pid, "SIGINT"]]);
    expect(JSON.parse(readFileSync(join(dir, RUNS_FILE), "utf8"))).toEqual([]);
  });
});

describe("withGuard", () => {
  it("runs the function and removes the guard, also when it throws", () => {
    expect(withGuard(dir, () => existsSync(join(dir, GUARD_FILE)))).toBe(true);
    expect(() =>
      withGuard(dir, () => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(existsSync(join(dir, GUARD_FILE))).toBe(false);
  });

  it("takes over a guard left by a dead process", () => {
    writeFileSync(join(dir, GUARD_FILE), "999999999");
    expect(withGuard(dir, () => 1)).toBe(1);
    expect(existsSync(join(dir, GUARD_FILE))).toBe(false);
  });

  it("takes over an old guard without a pid", () => {
    const path = join(dir, GUARD_FILE);
    writeFileSync(path, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(path, old, old);
    expect(withGuard(dir, () => 1)).toBe(1);
  });
});

describe("isAlive", () => {
  it("detects the current process", () => {
    expect(isAlive(process.pid)).toBe(true);
    expect(isAlive(999999999)).toBe(false);
  });
});
