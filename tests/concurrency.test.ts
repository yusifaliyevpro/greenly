import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readManifest } from "../src/lib/logs";

// Real CLI processes, started from source through jiti so no build is needed.
const CLI = [resolve("node_modules/jiti/lib/jiti-cli.mjs"), resolve("src/cli.ts")];
const STEP_MS = 1500;

let root: string;
let children: ChildProcess[];

type Run = { child: ChildProcess; done: Promise<{ code: number | null; stderr: string }> };
type Span = { run: string; check: string; start: number; end: number };

function greenly(run: string, ...args: string[]): Run {
  const child = spawn(process.execPath, [...CLI, ...args], {
    cwd: root,
    env: { ...process.env, RUN: run, NO_COLOR: "1" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  children.push(child);
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  return { child, done: new Promise((r) => child.on("close", (code) => r({ code, stderr }))) };
}

function configure(names: string[]): void {
  const checks = names.map((name) => ({ name, command: `node step.mjs ${name.toLowerCase()}` }));
  writeFileSync(join(root, "greenly.config.json"), JSON.stringify({ name: "demo", checks }));
}

/** Start/end of every check that ran, from the events the dummy checks append. */
function spans(): Span[] {
  const events = join(root, "events.txt");
  if (!existsSync(events)) return [];
  const result: Span[] = [];
  for (const line of readFileSync(events, "utf8").trim().split("\n")) {
    const [kind, run, check, at] = line.split(" ");
    if (kind === "start") result.push({ run, check, start: Number(at), end: Infinity });
    else result.find((s) => s.run === run && s.check === check)!.end = Number(at);
  }
  return result;
}

const span = (run: string, check: string) => spans().find((s) => s.run === run && s.check === check)!;
const overlap = (a: Span, b: Span) => a.start < b.end && b.start < a.end;

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (condition()) return;
    await sleep(25);
  }
  throw new Error("Timed out waiting for a condition");
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "greenly-concurrency-"));
  children = [];
  writeFileSync(
    join(root, "step.mjs"),
    `import { appendFileSync } from "node:fs";
const log = (kind) => appendFileSync("events.txt", [kind, process.env.RUN, process.argv[2], Date.now()].join(" ") + "\\n");
log("start");
setTimeout(() => log("end"), ${STEP_MS});
`,
  );
  configure(["A", "B", "C", "D"]);
});
afterEach(async () => {
  for (const child of children) child.kill();
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

describe("two greenly processes in one project", { timeout: 30_000 }, () => {
  it("run at the same time when they share no check, and keep both results", async () => {
    const one = greenly("one", "a", "b");
    const two = greenly("two", "c", "d");
    for (const { code, stderr } of await Promise.all([one.done, two.done])) {
      expect(code).toBe(0);
      expect(stderr).not.toContain("waiting");
    }
    expect(overlap(span("one", "a"), span("two", "c"))).toBe(true);
    const manifest = readManifest(join(root, "node_modules", ".cache", "greenly"));
    expect(manifest?.checks.map((c) => `${c.slug} ${c.status}`)).toEqual([
      "a passed",
      "b passed",
      "c passed",
      "d passed",
    ]);
  });

  it("wait only for the check they share, and name it", async () => {
    const one = greenly("one", "a", "b", "c");
    await until(() => spans().length > 0);
    const two = await greenly("two", "a").done;
    expect(two.stderr).toMatch(/"a".*waiting/);
    expect(span("two", "a").start).toBeGreaterThanOrEqual(span("one", "a").end);
    expect(overlap(span("two", "a"), span("one", "b"))).toBe(true);
    expect((await one.done).code).toBe(0);
  });

  it("wait fully when both run every check", async () => {
    configure(["A", "B"]);
    const one = greenly("one");
    await until(() => spans().length > 0);
    const two = greenly("two");
    const [, second] = await Promise.all([one.done, two.done]);
    expect(second.stderr).toContain("waiting");
    const ones = spans().filter((s) => s.run === "one");
    const twos = spans().filter((s) => s.run === "two");
    expect([ones.length, twos.length]).toEqual([2, 2]);
    expect(Math.min(...twos.map((s) => s.start))).toBeGreaterThanOrEqual(Math.max(...ones.map((s) => s.end)));
  });

  it("don't wait for a run that was killed", async () => {
    const one = greenly("one");
    await until(() => spans().length > 0);
    one.child.kill("SIGKILL");
    await one.done;
    const two = await greenly("two", "a").done;
    expect(two.code).toBe(0);
    expect(two.stderr).not.toContain("waiting");
  });

  it("end the command a killed run left behind", async () => {
    const slow = `node -e "const f=require('fs');f.writeFileSync('started','');setTimeout(()=>f.writeFileSync('late',''),8000)"`;
    const checks = [
      { name: "Slow", command: slow },
      { name: "B", command: "echo b" },
    ];
    writeFileSync(join(root, "greenly.config.json"), JSON.stringify({ checks }));
    const one = greenly("one", "slow");
    await until(() => existsSync(join(root, "started")));
    const started = Date.now();
    one.child.kill("SIGKILL");
    await one.done;
    expect((await greenly("two", "b").done).code).toBe(0);
    await sleep(Math.max(0, 9500 - (Date.now() - started)));
    expect(existsSync(join(root, "late"))).toBe(false);
  });
});
