import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import type { TestContext } from "vitest";
import { isAlive } from "../src/lib/guard";
import { readManifest } from "../src/lib/logs";
import { TEST_CLI_DIR } from "./build-cli";

// Real CLI processes, built from source by build-cli.ts.
const CLI = [resolve(TEST_CLI_DIR, "cli.js")];

/**
 * A check that logs its start and end, and runs until the test allows it to end.
 * Nothing depends on how fast processes start, so a busy machine can't break a test.
 */
const STEP = `import { appendFileSync, existsSync } from "node:fs";
const id = process.env.RUN + "-" + process.argv[2];
const log = (kind) => appendFileSync("events.txt", kind + " " + id + " " + process.pid + "\\n");
log("start");
const timer = setInterval(() => {
  if (!existsSync("go-" + id) && !existsSync("go-all")) return;
  clearInterval(timer);
  log("end");
}, 20);
setTimeout(() => process.exit(1), 25000).unref();
`;

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (condition()) return;
    await sleep(20);
  }
  throw new Error("Timed out waiting for a condition");
}

/** A temp project of its own for each test, so the tests can run at the same time. */
function project(onTestFinished: TestContext["onTestFinished"], names = ["A", "B", "C", "D"]) {
  const root = mkdtempSync(join(tmpdir(), "greenly-concurrency-"));
  writeFileSync(join(root, "step.mjs"), STEP);
  const checks = names.map((name) => ({ name, command: `node step.mjs ${name.toLowerCase()}` }));
  writeFileSync(join(root, "greenly.config.json"), JSON.stringify({ name: "demo", checks }));
  /** Let one step end ("one-a"), or all of them. */
  const allow = (id = "all") => writeFileSync(join(root, `go-${id}`), "");
  const events = () => {
    const path = join(root, "events.txt");
    return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : [];
  };
  /** Position of an event like "start one-a", or -1. */
  const at = (event: string) => events().findIndex((line) => line.startsWith(`${event} `));
  const happened = (...wanted: string[]) => until(() => wanted.every((name) => at(name) !== -1));
  const greenly = (run: string, ...args: string[]) => {
    const child = spawn(process.execPath, [...CLI, ...args], {
      cwd: root,
      env: { ...process.env, RUN: run, NO_COLOR: "1" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    const result = { child, stderr: "", done: new Promise<number | null>((r) => child.on("close", r)) };
    child.stderr.on("data", (chunk: Buffer) => (result.stderr += chunk.toString()));
    onTestFinished(() => void child.kill());
    return result;
  };
  onTestFinished(async () => {
    allow(); // Ends steps that are still running, or Windows can't delete the folder.
    await sleep(50);
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  return { root, allow, events, at, happened, greenly };
}

describe.concurrent("two greenly processes in one project", () => {
  it("run at the same time when they share no check, and keep both results", async ({ onTestFinished }) => {
    const { root, allow, happened, greenly } = project(onTestFinished);
    const one = greenly("one", "a", "b");
    const two = greenly("two", "c", "d");
    // Neither can end yet, so both running proves the overlap.
    await happened("start one-a", "start two-c");
    allow();
    expect(await Promise.all([one.done, two.done])).toEqual([0, 0]);
    expect(one.stderr + two.stderr).not.toContain("waiting");
    const manifest = readManifest(join(root, "node_modules", ".cache", "greenly"));
    expect(manifest?.checks.map((c) => `${c.slug} ${c.status}`)).toEqual([
      "a passed",
      "b passed",
      "c passed",
      "d passed",
    ]);
  });

  it("wait only for the check they share, and name it", async ({ onTestFinished }) => {
    const { allow, at, happened, greenly } = project(onTestFinished);
    const one = greenly("one", "a", "b");
    await happened("start one-a");
    const two = greenly("two", "a");
    await until(() => /"a".*waiting/.test(two.stderr));
    allow("one-a");
    // The first run is busy with "b" while the second one runs "a".
    await happened("start one-b", "start two-a");
    expect(at("start two-a")).toBeGreaterThan(at("end one-a"));
    allow();
    expect(await Promise.all([one.done, two.done])).toEqual([0, 0]);
  });

  it("wait fully when both run every check", async ({ onTestFinished }) => {
    const { allow, at, events, happened, greenly } = project(onTestFinished, ["A", "B"]);
    const one = greenly("one");
    await happened("start one-a");
    const two = greenly("two");
    await until(() => two.stderr.includes("waiting"));
    allow();
    expect(await Promise.all([one.done, two.done])).toEqual([0, 0]);
    expect(events()).toHaveLength(8);
    expect(at("start two-a")).toBeGreaterThan(at("end one-b"));
  });

  it("don't wait for a killed run, and end the command it left behind", async ({ onTestFinished }) => {
    const { allow, events, happened, greenly } = project(onTestFinished);
    const one = greenly("one");
    await happened("start one-a");
    one.child.kill("SIGKILL");
    await one.done;
    allow("two-a");
    const two = greenly("two", "a");
    expect(await two.done).toBe(0);
    expect(two.stderr).not.toContain("waiting");
    const leftover = Number(events()[0].split(" ")[2]);
    await until(() => !isAlive(leftover));
  });
});
