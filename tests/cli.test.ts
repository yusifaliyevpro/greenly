import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { TestContext } from "vitest";
import { TEST_CLI_DIR } from "./build-cli";

// The real CLI, built from source by build-cli.ts.
const CLI = [resolve(TEST_CLI_DIR, "cli.js")];

/** Env without anything that marks an agent, CI or a parent package manager script. */
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !/^(CI$|CLAUDE|AI_AGENT|CODEX|CURSOR|GITHUB_|GREENLY_|npm_)/i.test(key),
  ),
);

/** A temp project of its own for each test, so the tests can run at the same time. */
function project(onTestFinished: TestContext["onTestFinished"]) {
  const root = mkdtempSync(join(tmpdir(), "greenly-cli-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const config = (code: string) => writeFileSync(join(root, "greenly.config.mjs"), `export default ${code};`);
  const read = (name: string) => readFileSync(join(root, name), "utf8");
  const greenly = (args: string[], env: Record<string, string> = {}) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((done) => {
      const child = spawn(process.execPath, [...CLI, ...args], {
        cwd: root,
        env: { ...cleanEnv, NO_COLOR: "1", ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      child.on("close", (code) => done({ code, stdout, stderr }));
    });
  return { root, config, read, greenly };
}

const inner = (name: string) => JSON.stringify([process.execPath, ...CLI, name].map((s) => `"${s}"`).join(" "));
const AGENT = { AI_AGENT: "1" };

describe.concurrent("greenly CLI", () => {
  it("--json prints only JSON, whatever functions print, with rerun commands", async ({ onTestFinished }) => {
    const { config, greenly } = project(onTestFinished);
    config(`{ checks: [
      { name: "Fn", command: () => { console.log("noise"); throw new Error("bad"); }, onFail: "fixit" },
    ] }`);
    const { stdout, code } = await greenly(["--json"]);
    const report = JSON.parse(stdout);
    expect(code).toBe(1);
    expect(report).toMatchObject({ exitCode: 1, failed: 1, rerun: "npx greenly --failed" });
    expect(report.checks[0]).toMatchObject({
      slug: "fn",
      command: "command()",
      fixable: true,
      fix: "fixit",
      rerun: "npx greenly fn",
      output: "noise\nbad",
    });
  });

  it("--json reports errors before the run as JSON too", async ({ onTestFinished }) => {
    const { root, config, greenly } = project(onTestFinished);
    config(`{ checks: [{ name: "Oxlint", command: "echo a" }] }`);
    const unknown = await greenly(["--json", "oxlnt"]);
    expect(unknown.code).toBe(1);
    expect(JSON.parse(unknown.stdout).error).toContain("Unknown check: oxlnt (did you mean oxlint?)");
    writeFileSync(join(root, "greenly.config.mjs"), "export default {");
    expect(JSON.parse((await greenly(["--json"])).stdout).error).toContain("Could not load");
  });

  it("suggests mistyped flags and accepts --", async ({ onTestFinished }) => {
    const { config, greenly } = project(onTestFinished);
    config(`{ checks: [{ name: "A", command: "echo a" }] }`);
    const { stderr, code } = await greenly(["--stirct"]);
    expect(code).toBe(1);
    expect(stderr).toContain("--stirct (did you mean --strict?)");
    expect((await greenly(["--", "a"])).code).toBe(0);
  });

  it("--failed also runs checks added since the last run", async ({ onTestFinished }) => {
    const { config, greenly } = project(onTestFinished);
    config(`{ checks: [{ name: "A", command: "echo a" }] }`);
    await greenly([]);
    config(`{ checks: [{ name: "A", command: "echo a" }, { name: "New", command: "exit 1" }] }`);
    const { stdout, code } = await greenly(["--failed"], AGENT);
    expect(code).toBe(1);
    expect(stdout).toContain("✖ New");
    expect(stdout).toContain("0 passed, 1 failed");
  });

  it("skips checks by when, unless they are named", async ({ onTestFinished }) => {
    const { config, greenly } = project(onTestFinished);
    config(`{ checks: [{ name: "A", command: "echo a" }, { name: "Deploy", command: "echo d", when: ["ci"] }] }`);
    const local = await greenly([]);
    expect(local.stdout).toContain('Skipped here (see "when"): Deploy');
    expect((await greenly([], { CI: "1" })).stdout).toContain("2 passed");
    expect((await greenly(["deploy"])).stdout).toContain("PASSED: Deploy");
  });

  it("--list shows the checks without running them", async ({ onTestFinished }) => {
    const { root, config, greenly } = project(onTestFinished);
    config(`{ checks: [{ name: "A", command: "echo ran > ran.txt", onFail: "fix a", when: "ci" }] }`);
    expect((await greenly(["--list"])).stdout).toContain(
      "a  echo ran > ran.txt  (fix: fix a; when: ci (skipped here))",
    );
    const list = JSON.parse((await greenly(["--list", "--json"])).stdout);
    expect(list.checks[0]).toMatchObject({ slug: "a", fix: "fix a", runsHere: false });
    expect(existsSync(join(root, "ran.txt"))).toBe(false);
  });

  it("runs another check of the project inside a check, but not itself", async ({ onTestFinished }) => {
    const { config, greenly } = project(onTestFinished);
    config(`{ checks: [{ name: "Outer", command: ${inner("inner")} }, { name: "Inner", command: "echo hi" }] }`);
    expect((await greenly([])).stdout).toContain("2 passed");
    config(`{ checks: [{ name: "Loop", command: ${inner("loop")} }] }`);
    const loop = await greenly([]);
    expect(loop.code).toBe(1);
    expect(loop.stderr).toContain("without end");
  });

  it("compares with the last run, and shows agents only finished checks", async ({ onTestFinished }) => {
    const { config, greenly } = project(onTestFinished);
    config(`{ checks: [{ name: "A", command: "exit 1" }] }`);
    await greenly([]);
    config(`{ checks: [{ name: "A", command: "exit 0" }] }`);
    const { stdout } = await greenly(["-nh"], AGENT);
    expect(stdout).not.toContain("▶");
    expect(stdout).toContain("Since the last run: 1 now passing (a)");
  });
});

/** A project with a passing, a failing and a skipped check, and the env of a GitHub Actions job. */
const setupActions = ({ root, config }: ReturnType<typeof project>) => {
  config(`{ name: "Demo", checks: [
    { name: "Good", command: "node -e \\"process.stdout.write('no newline')\\"" },
    { name: "Bad", command: "node -e \\"console.error('100% broken');process.exit(1)\\"" },
    { name: "Local", command: "echo l", when: "local" },
  ] }`);
  return { GITHUB_ACTIONS: "true", CI: "true", GITHUB_STEP_SUMMARY: join(root, "summary.md") };
};

describe.concurrent("GitHub Actions", () => {
  it.for([[], ["--parallel"]])(
    "groups each check, annotates failures and writes the table %j",
    async (args, { onTestFinished }) => {
      const own = project(onTestFinished);
      const { read, greenly } = own;
      const { stdout, code } = await greenly(args, setupActions(own));
      expect(code).toBe(1);
      const lines = stdout.split(/\r?\n/);
      const commands = lines.filter((l) => l.startsWith("::")).map((l) => l.split("::").slice(1, 3));
      expect(commands.filter(([name]) => name === "endgroup")).toHaveLength(2);
      // Every group is closed before the next one opens.
      expect(commands.slice(0, 4).map(([name]) => name)).toEqual(["group", "endgroup", "group", "endgroup"]);
      expect(lines.indexOf("100% broken")).toBeLessThan(lines.lastIndexOf("::endgroup::"));
      expect(lines).toContain("::error title=Bad failed::100%25 broken");
      const summary = read("summary.md");
      expect(summary).toMatch(/^### Demo\n\n\| Check \| Result \| Time \|\n/);
      expect(summary).toMatch(/\| Good \| ✅ passed \| [\d.]+s \|\n\| Bad \| ❌ failed \| [\d.]+s \|/);
      expect(summary).toContain("Skipped here: Local");
    },
  );

  it("keeps --json pure, and stays quiet inside another check and outside Actions", async ({ onTestFinished }) => {
    const own = project(onTestFinished);
    const { root, greenly } = own;
    const env = setupActions(own);
    expect(JSON.parse((await greenly(["--json"], env)).stdout).failed).toBe(1);
    expect(existsSync(join(root, "summary.md"))).toBe(true);
    rmSync(join(root, "summary.md"));
    const parents = JSON.stringify([{ project: "/other", check: "outer" }]);
    expect((await greenly([], { ...env, GREENLY_PARENT_CHECKS: parents })).stdout).not.toContain("::");
    expect(existsSync(join(root, "summary.md"))).toBe(false);
    expect((await greenly([])).stdout).not.toContain("::");
  });
});

describe.concurrent("greenly init", () => {
  it("--help shows help and a closed stdin gives an error, not a prompt", async ({ onTestFinished }) => {
    const { root, greenly } = project(onTestFinished);
    expect((await greenly(["init", "--help"])).stdout).toContain("greenly init --yes");
    const { code, stdout } = await greenly(["init"]);
    expect(code).toBe(1);
    expect(stdout).toContain("--yes");
    expect(existsSync(join(root, "greenly.config.ts"))).toBe(false);
  });

  it("--yes sets up everything without questions, with the lockfile's package manager", async ({ onTestFinished }) => {
    const { root, read, greenly } = project(onTestFinished);
    const pkg = { name: "demo", scripts: { lint: "oxlint" }, devDependencies: { oxlint: "1", vitest: "1" } };
    writeFileSync(join(root, "package.json"), JSON.stringify(pkg, null, "\t"));
    writeFileSync(join(root, "pnpm-lock.yaml"), "");
    const args = ["init", "--yes", "--no-install", "--ext", "json", "--agents", "--stop-hook"];
    const { code } = await greenly(args, { npm_config_user_agent: "npm/11.0.0" });
    expect(code).toBe(0);
    expect(JSON.parse(read("greenly.config.json"))).toMatchObject({
      name: "demo",
      checks: [
        { name: "Oxlint", command: "pnpm lint" },
        { name: "Tests", command: "pnpm vitest run" },
      ],
    });
    expect(read("package.json")).toContain('\n\t\t"check": "greenly"');
    expect(read("AGENTS.md")).toContain("`pnpm check --failed`");
    expect(JSON.parse(read(".claude/settings.json")).hooks.Stop).toHaveLength(1);

    const again = await greenly(args);
    expect(again.code).toBe(0); // Only updates the agent parts.
    expect((await greenly(["init", "--yes"])).stdout).toContain("--force");
    expect((await greenly(["init", "--yes", "--checks", "oxlnt"])).stdout).toContain("did you mean oxlint?");
  });
});
