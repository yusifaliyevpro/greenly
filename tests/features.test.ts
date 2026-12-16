import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withAgentsSection, withStopHook } from "../src/lib/agent-setup";
import { loadConfig, runChecks } from "../src/lib/api";
import { captureOutput } from "../src/lib/capture";
import { changedFiles, fingerprint, takeSnapshot } from "../src/lib/git";
import { nestedEnv, parentChecks } from "../src/lib/nested";
import { descendants } from "../src/lib/process-tree";
import { parallelGroups, resolveParallel } from "../src/lib/runner";
import { stopHook } from "../src/lib/stop-hook";
import { suggest } from "../src/lib/suggest";
import type { GreenlyCheck } from "../src/lib/types";
import { detectEnvironment, splitByWhen } from "../src/lib/when";

// Real commands in a temp project: nothing is mocked here.
let root: string;
const startCwd = process.cwd();

const file = (name: string, text: string) => writeFileSync(join(root, name), text);
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root, stdio: "pipe" });
/** A check that passes when a.txt says "good". */
const checkA = `node -e "process.exit(require('fs').readFileSync('a.txt','utf8')==='good'?0:1)"`;
const writeA = (text: string) => `node -e "require('fs').writeFileSync('a.txt','${text}')"`;

const runFix = (onFail: GreenlyCheck["onFail"]) =>
  runChecks({ checks: [{ name: "A", command: checkA, onFail }] }, { autoFix: true, cwd: root });

const only = (when?: GreenlyCheck["when"]): GreenlyCheck => ({ name: String(when), command: "x", when });

const manifest = () => readFileSync(join(root, "node_modules/.cache/greenly/last-run.json"), "utf8");

const chatty = (name: string) => ({
  name,
  command: async () => {
    for (let i = 0; i < 3; i++) {
      process.stdout.write(`${name}${i} `);
      await sleep(5);
    }
    throw new Error("x");
  },
});
const grouped = (name: string, parallel?: boolean) => ({ name, command: "x", parallel });

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "greenly-features-")));
  file("a.txt", "bad");
  file("b.txt", "same");
  file(".gitignore", "node_modules\n");
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "init");
});
afterEach(() => {
  process.chdir(startCwd);
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

describe("fixers", { timeout: 20_000 }, () => {
  it("reports a fix only when the check passes again, and the files it changed", async () => {
    const { results, exitCode } = await runFix(writeA("good"));
    expect(results[0]).toMatchObject({ status: "fixed", changedFiles: ["a.txt"] });
    expect(exitCode).toBe(0);
  });

  it("fails when the fixer succeeds without fixing anything", async () => {
    const { results, exitCode } = await runFix(`node -e "process.exit(0)"`);
    expect(results[0]).toMatchObject({ status: "failed", changedFiles: [] });
    expect(exitCode).toBe(1);
  });

  it("survives a fixer that prints more than 1 MiB, and keeps its stderr", async () => {
    const { results } = await runFix(() => {
      process.stderr.write("from the fixer\n");
      writeFileSync(join(root, "a.txt"), "good");
      // Not console.log: Vitest replaces it and would print every line.
      for (let i = 0; i < 30_000; i++) process.stdout.write("reformatted some file with a long enough name\n");
    });
    expect(results[0].status).toBe("fixed");
    const shell = await runFix(
      `node -e "for(let i=0;i<40000;i++)console.log('reformatted some file with a long name')" && ${writeA("good")}`,
    );
    expect(shell.results[0].status).toBe("passed"); // a.txt was already fixed above
    file("a.txt", "bad");
    const again = await runFix(
      `node -e "for(let i=0;i<40000;i++)console.log('reformatted some file with a long name')" && ${writeA("good")}`,
    );
    expect(again.results[0].status).toBe("fixed");
  });
});

describe("timeout", { timeout: 20_000 }, () => {
  it("ends a command and everything it started", async () => {
    const started = Date.now();
    const command = `node -e "setTimeout(()=>require('fs').writeFileSync('late.txt',''),3000)"`;
    const { results } = await runChecks({ checks: [{ name: "A", command, timeout: 500 }] }, { cwd: root });
    expect(results[0]).toMatchObject({ status: "failed", timedOut: true });
    expect(results[0].output).toContain("Timed out after 0.5s.");
    await sleep(Math.max(0, 4000 - (Date.now() - started)));
    expect(existsSync(join(root, "late.txt"))).toBe(false);
  });

  it("aborts a function's signal", async () => {
    let aborted = false;
    const command: GreenlyCheck["command"] = ({ signal }) =>
      new Promise(() => signal.addEventListener("abort", () => (aborted = true)));
    const { results } = await runChecks({ checks: [{ name: "A", command, timeout: 50 }] });
    expect(results[0]).toMatchObject({ status: "failed", timedOut: true });
    expect(aborted).toBe(true);
  });
});

describe("parallel", { timeout: 20_000 }, () => {
  it("runs at most the given number of checks at once and reports in config order", async () => {
    let now = 0;
    let most = 0;
    const command = async () => {
      most = Math.max(most, ++now);
      await sleep(40 - now * 10);
      now--;
    };
    const checks = ["A", "B", "C", "D", "E"].map((name) => ({ name, command }));
    const { results } = await runChecks({ checks, parallel: 2 });
    expect(most).toBe(2);
    expect(results.map((r) => r.name)).toEqual(["A", "B", "C", "D", "E"]);
  });

  it("keeps the output of parallel functions apart", async () => {
    const { results } = await runChecks({ checks: [chatty("A"), chatty("B")], parallel: true });
    expect(results.map((r) => r.output)).toEqual(["A0 A1 A2 x", "B0 B1 B2 x"]);
  });

  it("runs fixers only when no other check is running", async () => {
    const events: string[] = [];
    let fixed = false;
    await runChecks(
      {
        checks: [
          {
            name: "A",
            command: () => {
              if (!fixed) throw new Error("x");
            },
            onFail: () => {
              events.push("fix");
              fixed = true;
            },
          },
          {
            name: "B",
            command: async () => {
              await sleep(60);
              events.push("b done");
            },
          },
        ],
      },
      { parallel: true, autoFix: true },
    );
    expect(events).toEqual(["b done", "fix"]);
  });

  it("stops running checks with bail", async () => {
    const checks: GreenlyCheck[] = [
      { name: "Slow", command: `node -e "setTimeout(()=>{},15000)"` },
      { name: "Fails", command: `node -e "process.exit(1)"` },
      { name: "Never", command: "echo hi", parallel: false },
    ];
    const { results, notRun } = await runChecks({ checks }, { parallel: 2, bail: true, cwd: root });
    expect(results.map((r) => r.status)).toEqual(["not-run", "failed", "not-run"]);
    expect(notRun).toBe(2);
  });

  it("gives parallel: false checks a group of their own", () => {
    const groups = parallelGroups([grouped("a"), grouped("b"), grouped("c", false), grouped("d"), grouped("e")]);
    expect(groups.map((g) => g.map((c) => c.name).join(""))).toEqual(["ab", "c", "de"]);
  });

  it("resolves the number of checks at once", () => {
    expect(resolveParallel(undefined)).toBe(1);
    expect(resolveParallel(false)).toBe(1);
    expect(resolveParallel(7)).toBe(7);
    expect(resolveParallel(true)).toBeLessThanOrEqual(4);
  });
});

describe("function check context", () => {
  it("captures logs, reports warn() as a warning, and prints nothing itself", async () => {
    const { results } = await runChecks({
      checks: [
        {
          name: "A",
          command: ({ log, warn }) => {
            log("checked %d files", 3);
            warn("one is old");
          },
        },
      ],
    });
    expect(results[0]).toMatchObject({ status: "warned", reason: "warnings" });
    expect(results[0].output).toBe("checked 3 files\nwarning: one is old");
  });

  it("restores process.stdout after a capture", async () => {
    const before = Object.getOwnPropertyDescriptor(process.stdout, "write");
    const chunks: string[] = [];
    await captureOutput(
      (chunk) => chunks.push(chunk.toString()),
      () => void process.stdout.write("in"),
    );
    expect(chunks).toEqual(["in"]);
    expect(Object.getOwnPropertyDescriptor(process.stdout, "write")?.value).toBe(before?.value);
  });
});

describe("when", () => {
  it("detects the environment", () => {
    expect(detectEnvironment({})).toEqual({ ci: false, agent: false, local: true });
    expect(detectEnvironment({ CI: "true", CLAUDECODE: "1" })).toEqual({ ci: true, agent: true, local: false });
    expect(detectEnvironment({ CI: "false" }).local).toBe(true);
  });

  it("selects by one, several or a function", () => {
    const checks = [only(), only("ci"), only(["ci", "agent"]), only("local"), only((env) => env.agent)];
    const { active, skipped } = splitByWhen(checks, { ci: false, agent: true, local: false });
    expect(active).toEqual([checks[0], checks[2], checks[4]]);
    expect(skipped).toEqual([checks[1], checks[3]]);
  });
});

describe("snapshots", () => {
  it("depend on content only", async () => {
    const first = await takeSnapshot(root);
    file("c.txt", "new");
    const second = await takeSnapshot(root);
    expect(changedFiles(first!, second!, root)).toEqual(["c.txt"]);
    git("add", ".");
    git("commit", "-qm", "c");
    expect(fingerprint(await takeSnapshot(root))).toBe(fingerprint(second));
    rmSync(join(root, "c.txt"));
    expect(fingerprint(await takeSnapshot(root))).toBe(fingerprint(first));
  });

  it("are undefined outside git", async () => {
    const outside = mkdtempSync(join(tmpdir(), "greenly-nogit-"));
    expect(await takeSnapshot(outside)).toBeUndefined();
    rmSync(outside, { recursive: true });
  });
});

describe("JS API", () => {
  it("loads a config and runs chosen checks", async () => {
    const checks = [
      { name: "A", command: "exit 1" },
      { name: "B", command: "echo hi" },
    ];
    file("greenly.config.json", JSON.stringify({ checks }));
    const config = await loadConfig(root);
    const result = await runChecks(config, { checks: ["b"], cwd: root });
    expect(result).toMatchObject({ exitCode: 0, passed: 1, failed: 0 });
    await expect(runChecks(config, { checks: ["c"] })).rejects.toThrow("Unknown check: c");
  });

  it("stops when aborted", async () => {
    const controller = new AbortController();
    const checks = [
      { name: "A", command: () => controller.abort() },
      { name: "B", command: "echo hi" },
    ];
    const result = await runChecks({ checks }, { signal: controller.signal });
    expect(result.exitCode).toBe(1);
    expect(result.results[1].status).toBe("not-run");
  });
});

describe("stop hook", { timeout: 30_000 }, () => {
  it("blocks while checks fail, and lets the agent go when nothing changed or all pass", async () => {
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

  it("does nothing without a config", async () => {
    expect(await stopHook({ cwd: root })).toBeUndefined();
  });
});

describe("agent setup", () => {
  it("adds the AGENTS.md section once and replaces only that section", () => {
    const first = withAgentsSection("# My project\n\nHello.\n", "pnpm check");
    expect(first.startsWith("# My project\n\nHello.\n\n<!-- greenly:start -->")).toBe(true);
    const second = withAgentsSection(`${first}\n## After\n`, "npm run check --");
    expect(second.match(/greenly:start/g)).toHaveLength(1);
    expect(second).toContain("Run `npm run check` to verify");
    expect(second).toContain("`npm run check -- --failed`");
    expect(second).toContain("## After");
    expect(withAgentsSection("", "pnpm check")).toMatch(/^# AGENTS\.md\n/);
  });

  it("adds the Stop hook next to existing settings, once", () => {
    const settings = { model: "x", hooks: { Stop: [{ hooks: [] }], PreToolUse: [] } };
    const updated = withStopHook(settings);
    expect(updated).toMatchObject({ model: "x", hooks: { PreToolUse: [] } });
    expect(JSON.stringify(updated)).toContain('"stop-hook"');
    expect(withStopHook(updated!)).toBe(updated);
    expect(withStopHook({ hooks: { Stop: "x" } })).toBeUndefined();
  });
});

describe("small helpers", () => {
  it("suggests the likely name", () => {
    const names = ["typescript", "oxlint", "oxfmt", "tests"];
    expect(suggest("oxlnt", names)).toBe("oxlint");
    expect(suggest("test", names)).toBe("tests");
    expect(suggest("type", names)).toBe("typescript");
    expect(suggest("--fxi", ["--fix", "--failed"])).toBe("--fix");
    expect(suggest("deploy", names)).toBeUndefined();
  });

  it("finds a process's descendants", () => {
    expect(descendants(10, "  10  1\n  11 10\n  12 11\n  13  1\n")).toEqual([10, 11, 12]);
  });

  it("passes running checks on to nested runs of the same project", () => {
    const env = nestedEnv({}, "/p", "tests");
    expect(parentChecks(nestedEnv(env, "/p", "build"), "/p")).toEqual(["tests", "build"]);
    expect(parentChecks(env, "/other")).toEqual([]);
    expect(parentChecks({ GREENLY_PARENT_CHECKS: "{broken" }, "/p")).toEqual([]);
  });
});
