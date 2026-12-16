import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withAgentsSection, withStopHook } from "../src/lib/agent-setup";
import { loadConfig, runChecks } from "../src/lib/api";
import { captureOutput } from "../src/lib/capture";
import { isAlive } from "../src/lib/guard";
import { canRedraw, printAbove, setLiveLines } from "../src/lib/live";
import { nestedEnv, parentChecks } from "../src/lib/nested";
import { descendants } from "../src/lib/process-tree";
import { planGroups, resolveParallel } from "../src/lib/runner";
import { suggest } from "../src/lib/suggest";
import type { GreenlyCheck } from "../src/lib/types";
import { detectEnvironment, splitByWhen } from "../src/lib/when";

// Real commands in a temp project: nothing is mocked here.
let root: string;
const startCwd = process.cwd();

const file = (name: string, text: string) => writeFileSync(join(root, name), text);
const only = (when?: GreenlyCheck["when"]): GreenlyCheck => ({ name: String(when), command: "x", when });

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
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "greenly-features-")));
  file("a.txt", "bad");
});
afterEach(() => {
  process.chdir(startCwd);
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

describe("timeout", () => {
  it("fails the check and says so", async () => {
    const command = `node -e "setTimeout(()=>{},60000)"`;
    const { results } = await runChecks({ checks: [{ name: "A", command, timeout: 200 }] }, { cwd: root });
    expect(results[0]).toMatchObject({ status: "failed", timedOut: true });
    expect(results[0].output).toContain("Timed out after 0.2s.");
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

describe("parallel", () => {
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

  it.each([
    // [config, flag, per check, groups: "+" runs at the same time, "-" one by one]
    ["off", undefined, undefined, "?????", "-abcde"],
    ["only some checks marked", undefined, undefined, "yyy??", "+abc -de"],
    ["marked checks apart", undefined, undefined, "y?yy?", "-a -b +cd -e"],
    ["on, one check alone", true, undefined, "??n??", "+ab -c +de"],
    ["on, marks change nothing", true, undefined, "yyy??", "+abcde"],
    ["config false, some marked", false, undefined, "yy???", "+ab -cde"],
    ["--no-parallel", true, false, "yyy??", "-abcde"],
    ["--parallel", undefined, true, "???nn", "+abc -de"],
    ["--parallel=1", true, 1, "yyy??", "-abcde"],
  ])("plans groups: %s", (_name, parallel, flag, marks, expected) => {
    const value: Record<string, boolean | undefined> = { y: true, n: false };
    const checks = ["a", "b", "c", "d", "e"].map((name, i) => ({ name, command: "x", parallel: value[marks[i]] }));
    const { groups } = planGroups({ checks, parallel }, flag);
    const text = groups.map((g) => (g.parallel ? "+" : "-") + g.checks.map((c) => c.name).join("")).join(" ");
    expect(text).toBe(expected);
  });

  it("runs only marked neighbors at the same time", async () => {
    let now = 0;
    const seen: Record<string, number> = {};
    const check = (name: string, parallel?: boolean) => ({
      name,
      parallel,
      command: async () => {
        now++;
        await sleep(40);
        seen[name] = now;
        await sleep(40);
        now--;
      },
    });
    await runChecks({ checks: [check("A", true), check("B", true), check("C"), check("D")] });
    expect(seen).toEqual({ A: 2, B: 2, C: 1, D: 1 });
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

  it("ends a command and everything it started when aborted", async () => {
    const pidFile = join(root, "pid");
    const command = `node -e "require('fs').writeFileSync('pid',String(process.pid));setTimeout(()=>{},60000)"`;
    const controller = new AbortController();
    const run = runChecks({ checks: [{ name: "A", command }] }, { cwd: root, signal: controller.signal });
    const pid = await vi.waitFor(() => {
      const text = readFileSync(pidFile, "utf8");
      expect(text).not.toBe("");
      return Number(text);
    }, 20_000);
    controller.abort();
    expect((await run).results[0].status).toBe("not-run");
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false), 10_000);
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

/** Moves the cursor up and clears everything below it. */
const up = (n: number) => `\x1b[${n}A\x1b[0J`;

describe("live lines", () => {
  it("stay below what is printed, and are erased before it", () => {
    let screen = "";
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      screen += String(chunk);
      return true;
    });
    setLiveLines(["▶ A...", "▶ B..."]);
    printAbove(() => void process.stdout.write("done\n"));
    setLiveLines(["▶ B..."]);
    setLiveLines([]);
    printAbove(() => void process.stdout.write("end\n"));
    write.mockRestore();
    expect(screen).toBe(`▶ A...\n▶ B...\n${up(2)}done\n▶ A...\n▶ B...\n${up(2)}▶ B...\n${up(1)}end\n`);
  });

  it("need a real terminal", () => {
    expect(canRedraw({}, true)).toBe(true);
    expect(canRedraw({}, false)).toBe(false);
    expect(canRedraw({ TERM: "dumb" }, true)).toBe(false);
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
