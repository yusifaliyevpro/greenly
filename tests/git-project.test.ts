import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TestContext } from "vitest";
import { runChecks } from "../src/lib/api";
import { changedFiles, fingerprint, takeSnapshot } from "../src/lib/git";
import { stopHook } from "../src/lib/stop-hook";
import type { GreenlyCheck } from "../src/lib/types";

const execFileAsync = promisify(execFile);

/** A check that passes when a.txt says "good". */
const checkA = `node -e "process.exit(require('fs').readFileSync('a.txt','utf8')==='good'?0:1)"`;
const writeA = (text: string) => `node -e "require('fs').writeFileSync('a.txt','${text}')"`;

/** A git project of its own for each test, with real commands, so the tests can run at the same time. */
function project(onTestFinished: TestContext["onTestFinished"]) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "greenly-git-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const file = (name: string, text: string) => writeFileSync(join(root, name), text);
  const git = (...args: string[]) =>
    execFileAsync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root });
  const initGit = async () => {
    file("a.txt", "bad");
    file("b.txt", "same");
    file(".gitignore", "node_modules\n");
    await git("init", "-q");
    await git("add", ".");
    await git("commit", "-qm", "init");
  };
  const runFix = (onFail: GreenlyCheck["onFail"]) =>
    runChecks({ checks: [{ name: "A", command: checkA, onFail }] }, { autoFix: true, cwd: root });
  const manifest = () => readFileSync(join(root, "node_modules/.cache/greenly/last-run.json"), "utf8");
  return { root, file, git, initGit, runFix, manifest };
}

describe.concurrent("fixers", () => {
  it("reports a fix only when the check passes again, and the files it changed", async ({ onTestFinished }) => {
    const { initGit, runFix } = project(onTestFinished);
    await initGit();
    const { results, exitCode } = await runFix(writeA("good"));
    expect(results[0]).toMatchObject({ status: "fixed", changedFiles: ["a.txt"] });
    expect(exitCode).toBe(0);
  });

  it("fails when the fixer succeeds without fixing anything, and keeps the fixer's stderr", async ({
    onTestFinished,
  }) => {
    const { initGit, runFix } = project(onTestFinished);
    await initGit();
    const { results, exitCode } = await runFix(`node -e "console.error('from the fixer')"`);
    expect(results[0]).toMatchObject({ status: "failed", changedFiles: [] });
    expect(results[0].output).toContain("from the fixer");
    expect(exitCode).toBe(1);
  });

  it("survives a fixer that prints more than 1 MiB", async ({ onTestFinished }) => {
    const { initGit, runFix } = project(onTestFinished);
    await initGit();
    const noise = `node -e "for(let i=0;i<40000;i++)console.log('reformatted some file with a long name')"`;
    expect((await runFix(`${noise} && ${writeA("good")}`)).results[0].status).toBe("fixed");
  });
});

describe.concurrent("snapshots", () => {
  it("depend on content only", async ({ onTestFinished }) => {
    const { initGit, root, file, git } = project(onTestFinished);
    await initGit();
    const first = await takeSnapshot(root);
    file("c.txt", "new");
    const second = await takeSnapshot(root);
    expect(changedFiles(first!, second!, root)).toEqual(["c.txt"]);
    await git("add", ".");
    await git("commit", "-qm", "c");
    expect(fingerprint(await takeSnapshot(root))).toBe(fingerprint(second));
    rmSync(join(root, "c.txt"));
    expect(fingerprint(await takeSnapshot(root))).toBe(fingerprint(first));
  });

  it("are undefined outside git", async ({ onTestFinished }) => {
    const { initGit } = project(onTestFinished);
    await initGit();
    const outside = mkdtempSync(join(tmpdir(), "greenly-nogit-"));
    expect(await takeSnapshot(outside)).toBeUndefined();
    rmSync(outside, { recursive: true });
  });
});

// One at a time: the hook reads the env and changes the current folder.
describe("stop hook", () => {
  const startCwd = process.cwd();
  // Runs before the test's own cleanup: Windows can't delete the current folder.
  afterEach(() => {
    process.chdir(startCwd);
    vi.unstubAllEnvs();
  });

  it("blocks while checks fail, and lets the agent go when nothing changed or all pass", async ({ onTestFinished }) => {
    const { initGit, root, file, manifest } = project(onTestFinished);
    await initGit();
    vi.stubEnv("CLAUDE_PROJECT_DIR", root);
    file("greenly.config.json", JSON.stringify({ checks: [{ name: "A", command: checkA }] }));
    const blocked = await stopHook({});
    expect(blocked).toMatchObject({ decision: "block" });
    expect(JSON.stringify(blocked)).toContain("greenly a");

    // Sent back, changed nothing: don't loop.
    expect(await stopHook({ stop_hook_active: true })).toHaveProperty("systemMessage");
    // Sent back and edited, still failing: keep going.
    file("a.txt", "worse");
    expect(await stopHook({ stop_hook_active: true })).toMatchObject({ decision: "block" });

    file("a.txt", "good");
    expect(await stopHook({ stop_hook_active: true })).toBeUndefined();
    // Same files: answered from the saved result, without running the check.
    const saved = manifest();
    expect(await stopHook({})).toBeUndefined();
    expect(manifest()).toBe(saved);
  });

  it("does nothing without a config", async ({ onTestFinished }) => {
    const { initGit, root } = project(onTestFinished);
    await initGit();
    expect(await stopHook({ cwd: root })).toBeUndefined();
  });
});
