import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { type MockInstance, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  spawn: vi.fn<() => void>(),
}));
// Covered by git-project.test.ts with real git, which is slow to start.
vi.mock("../src/lib/git", () => ({ takeSnapshot: async () => undefined, fingerprint: () => undefined }));
vi.mock("@clack/prompts", () => ({
  intro: vi.fn<() => void>(),
  outro: vi.fn<() => void>(),
  cancel: vi.fn<() => void>(),
  CANCEL_SYMBOL: Symbol("cancel"),
  confirm: vi.fn<() => void>(),
  isCancel: (v: unknown) => typeof v === "symbol",
  log: {
    step: vi.fn<() => void>(),
    success: vi.fn<() => void>(),
    error: vi.fn<() => void>(),
    warn: vi.fn<() => void>(),
    info: vi.fn<() => void>(),
  },
}));

import { ChildProcess, spawn } from "node:child_process";
import { CANCEL_SYMBOL as CANCELLED, confirm } from "@clack/prompts";
import { LogStore } from "../src/lib/logs";
import { runChecks } from "../src/lib/runner";
import type { GreenlyConfig } from "../src/lib/types";

const mockSpawn = vi.mocked(spawn);
const mockConfirm = vi.mocked(confirm);
let stdoutWrite: MockInstance;
let stderrWrite: MockInstance;

// What Node prints to stderr when oxlint/oxfmt load a TS config in a project without "type": "module".
const NODE_WARNING = [
  "(node:25260) [MODULE_TYPELESS_PACKAGE_JSON] Warning: Module type of file:///C:/proj/oxlint.config.ts?cache=1790963441080 is not specified and it doesn't parse as CommonJS.",
  "Reparsing as ES module because module syntax was detected. This incurs a performance overhead.",
  'To eliminate this warning, add "type": "module" to C:\\proj\\package.json.',
  "(Use `node --trace-warnings ...` to show where the warning was created)",
].join("\n");

/** Fake child process that emits the given output, then exits with `code`. */
function fakeChild(code: number, stdout = "", stderr = ""): ChildProcess {
  const child = new ChildProcess();
  const out = new PassThrough();
  const err = new PassThrough();
  child.stdout = out;
  child.stderr = err;
  setImmediate(() => {
    if (stdout) out.emit("data", Buffer.from(stdout));
    if (stderr) err.emit("data", Buffer.from(stderr));
    child.emit("close", code);
  });
  return child;
}

/** Whether the "fixup" command ran: "fail-once" passes after it. */
let fixed = false;

// A command "fails" when its text contains "fail", and prints lint warnings when it contains "warn".
beforeEach(() => {
  vi.clearAllMocks();
  // Silence the runner's own banner/output so it doesn't flood the test report.
  vi.spyOn(console, "log").mockImplementation(() => {});
  stdoutWrite = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  fixed = false;
  mockSpawn.mockImplementation((cmd: string) => {
    if (cmd === "fixup") {
      fixed = true;
      return fakeChild(0);
    }
    if (cmd === "fail-once" && fixed) return fakeChild(0);
    if (cmd.includes("fail")) return fakeChild(1, "", "boom\n");
    if (cmd.includes("stderr-warn")) {
      return fakeChild(0, "Found 0 warnings and 0 errors.\n", `${NODE_WARNING}\nWARN 2 warnings from a dependency\n`);
    }
    if (cmd.includes("warn")) return fakeChild(0, "Found 2 warnings and 0 errors.\n");
    return fakeChild(0, "Found 0 warnings and 0 errors.\n");
  });
});

function config(checks: GreenlyConfig["checks"]): GreenlyConfig {
  return { name: "Test", checks };
}

describe("runChecks", () => {
  it("passes when every command succeeds", async () => {
    const result = await runChecks(config([{ name: "A", command: "ok" }]), { interactive: false });
    expect(result.exitCode).toBe(0);
    expect(result.results[0].status).toBe("passed");
  });

  it("passes when a function command resolves", async () => {
    const fn = vi.fn<() => Promise<void>>(async () => {});
    const result = await runChecks(config([{ name: "A", command: fn }]), { interactive: false });
    expect(fn).toHaveBeenCalledOnce();
    expect(result.exitCode).toBe(0);
    expect(result.results[0].status).toBe("passed");
  });

  it("fails when a function command throws", async () => {
    const result = await runChecks(
      config([
        {
          name: "A",
          command: async () => {
            throw new Error("boom");
          },
        },
      ]),
      { interactive: false },
    );
    expect(result.exitCode).toBe(1);
    expect(result.results[0].status).toBe("failed");
  });

  it("does not shell out for a function command", async () => {
    await runChecks(config([{ name: "A", command: () => {} }]), { interactive: false });
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it("streams the command's stdout live", async () => {
    await runChecks(config([{ name: "A", command: "warn" }]), { interactive: false });
    expect(stdoutWrite).toHaveBeenCalledWith(Buffer.from("Found 2 warnings and 0 errors.\n"));
  });

  it("marks a passing command that prints warnings as warned (not passed)", async () => {
    const result = await runChecks(config([{ name: "Lint", command: "oxlint warn" }]), { interactive: false });
    expect(result.results[0]).toMatchObject({ name: "Lint", status: "warned", reason: "warnings" });
    expect(result.warned).toBe(1);
    expect(result.exitCode).toBe(0);
  });

  it("never prints 'All checks passed' when a check has warnings", async () => {
    await runChecks(config([{ name: "Lint", command: "oxlint warn" }]), { interactive: false });
    const logged = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(logged).not.toContain("All checks passed");
    expect(logged).toContain("WARNINGS: Lint");
  });

  it("lists warned checks with their reason in one summary", async () => {
    await runChecks(
      config([
        { name: "Lint", command: "oxlint warn" },
        { name: "Build", command: "fail", optional: true },
      ]),
      { interactive: false },
    );
    // Strip colors: with FORCE_COLOR a reset code sits between "Lint" and the newline.
    const logged = stripVTControlCharacters(vi.mocked(console.log).mock.calls.flat().join("\n"));
    expect(logged).toContain("2 warned");
    expect(logged).toContain("• Lint\n");
    expect(logged).not.toContain("(warnings)");
    expect(logged).toContain("• Build (optional, failed)");
  });

  it("fails the run on warnings with strict", async () => {
    const result = await runChecks(config([{ name: "Lint", command: "oxlint warn" }]), {
      interactive: false,
      strict: true,
    });
    expect(result.exitCode).toBe(1);
    expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toContain("Strict mode");
  });

  it("fails the run on a failed optional check with strict", async () => {
    const result = await runChecks(config([{ name: "Build", command: "fail", optional: true }]), {
      interactive: false,
      strict: true,
    });
    expect(result.exitCode).toBe(1);
  });

  it("passes with strict when every check is clean", async () => {
    const result = await runChecks(config([{ name: "A", command: "ok" }]), { interactive: false, strict: true });
    expect(result.exitCode).toBe(0);
  });

  it("ignores warnings on stderr (Node / package-manager noise)", async () => {
    const result = await runChecks(config([{ name: "Lint", command: "stderr-warn" }]), { interactive: false });
    expect(result.results[0].status).toBe("passed");
    expect(stderrWrite).not.toHaveBeenCalled();
  });

  it("passes when warnings are ignored for the check", async () => {
    const result = await runChecks(config([{ name: "Lint", command: "oxlint warn", ignoreWarnings: true }]), {
      interactive: false,
    });
    expect(result.results[0].status).toBe("passed");
  });

  it("does not run the fixer for warnings", async () => {
    await runChecks(config([{ name: "Lint", command: "oxlint warn", onFail: "fixup" }]), {
      autoFix: true,
      interactive: false,
    });
    expect(mockSpawn).toHaveBeenCalledOnce();
  });

  it("fails a non-optional check with no fixer", async () => {
    const result = await runChecks(config([{ name: "A", command: "fail" }]), { interactive: false });
    expect(result.exitCode).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.results[0].status).toBe("failed");
  });

  it("warns (does not fail) an optional check", async () => {
    const result = await runChecks(config([{ name: "A", command: "fail", optional: true }]), {
      interactive: false,
    });
    expect(result.exitCode).toBe(0);
    expect(result.results[0]).toMatchObject({ name: "A", status: "warned", reason: "optional" });
  });

  it("auto-runs a string fixer with autoFix and marks it fixed", async () => {
    const result = await runChecks(config([{ name: "A", command: "fail-once", onFail: "fixup" }]), {
      autoFix: true,
      interactive: false,
    });
    expect(result.exitCode).toBe(0);
    expect(result.results[0].status).toBe("fixed");
    expect(mockSpawn.mock.calls.map(([cmd]) => cmd)).toEqual(["fail-once", "fixup", "fail-once"]);
  });

  it("records failure when the fixer itself fails", async () => {
    const result = await runChecks(config([{ name: "A", command: "fail", onFail: "fail-fix" }]), {
      autoFix: true,
      interactive: false,
    });
    expect(result.exitCode).toBe(1);
    expect(result.results[0].status).toBe("failed");
  });

  it("invokes an onFail function", async () => {
    const fix = vi.fn<() => Promise<void>>(async () => {
      fixed = true;
    });
    const result = await runChecks(config([{ name: "A", command: "fail-once", onFail: fix }]), {
      autoFix: true,
      interactive: false,
    });
    expect(fix).toHaveBeenCalledOnce();
    expect(result.results[0].status).toBe("fixed");
  });

  it("forwards the actual thrown error to an onFail function", async () => {
    const boom = new Error("boom");
    const fix = vi.fn<(ctx: { error: unknown }) => void>();
    await runChecks(
      config([
        {
          name: "A",
          command: () => {
            throw boom;
          },
          onFail: fix,
        },
      ]),
      { autoFix: true, interactive: false },
    );
    expect(fix).toHaveBeenCalledWith(expect.objectContaining({ error: boom }));
  });

  it("prompts in interactive mode and fixes on yes", async () => {
    mockConfirm.mockResolvedValue(true);
    const result = await runChecks(config([{ name: "A", command: "fail-once", onFail: "fixup" }]), {
      interactive: true,
    });
    expect(mockConfirm).toHaveBeenCalledOnce();
    expect(result.results[0].status).toBe("fixed");
  });

  it("still fails when the fixer succeeds but the check doesn't pass", async () => {
    const result = await runChecks(config([{ name: "A", command: "fail", onFail: "fixup" }]), {
      autoFix: true,
      interactive: false,
    });
    expect(result.results[0].status).toBe("failed");
    expect(result.exitCode).toBe(1);
  });

  it("prints the summary and the checks that didn't run when a prompt is cancelled", async () => {
    mockConfirm.mockResolvedValue(CANCELLED);
    const result = await runChecks(
      config([
        { name: "A", command: "fail", optional: true, onFail: "fixup" },
        { name: "B", command: "ok" },
      ]),
    );
    expect(result.results.map((r) => r.status)).toEqual(["warned", "not-run"]);
    expect(result.exitCode).toBe(1);
    const logged = stripVTControlCharacters(vi.mocked(console.log).mock.calls.flat().join("\n"));
    expect(logged).toContain("Not run:\n  • B");
    expect(logged).not.toContain("No failures");
  });

  it("prompts in interactive mode and skips on no", async () => {
    mockConfirm.mockResolvedValue(false);
    const result = await runChecks(config([{ name: "A", command: "fail", onFail: "fixup" }]), {
      interactive: true,
    });
    expect(result.results[0].status).toBe("failed");
    expect(result.exitCode).toBe(1);
  });

  it("never prompts when non-interactive", async () => {
    const result = await runChecks(config([{ name: "A", command: "fail", onFail: "fixup" }]), {
      interactive: false,
    });
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(result.results[0].status).toBe("failed");
  });

  it("does not hang on a non-interactive run with a fixable failure", async () => {
    // A real prompt blocks on stdin. If the runner ever awaited it here, this
    // never-resolving confirm would hang the run and the test would time out.
    mockConfirm.mockReturnValue(new Promise(() => {}));
    const result = await runChecks(config([{ name: "A", command: "fail", onFail: "fixup" }]), {
      interactive: false,
    });
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(result.exitCode).toBe(1);
  });

  it("does not hang with --yes even with a fixable failure", async () => {
    mockConfirm.mockReturnValue(new Promise(() => {}));
    const result = await runChecks(config([{ name: "A", command: "fail-once", onFail: "fixup" }]), {
      autoFix: true,
      interactive: false,
    });
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(result.results[0].status).toBe("fixed");
  });

  it("stops at the first failure with bail and reports the rest as not run", async () => {
    const result = await runChecks(
      config([
        { name: "A", command: "fail" },
        { name: "B", command: "ok" },
      ]),
      { interactive: false, bail: true },
    );
    expect(mockSpawn).toHaveBeenCalledOnce();
    expect(result.results.map((r) => r.status)).toEqual(["failed", "not-run"]);
    expect(result.notRun).toBe(1);
    expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toContain("1 not run");
  });

  it("does not bail on a failed optional check", async () => {
    const result = await runChecks(
      config([
        { name: "A", command: "fail", optional: true },
        { name: "B", command: "ok" },
      ]),
      { interactive: false, bail: true },
    );
    expect(result.results.map((r) => r.status)).toEqual(["warned", "passed"]);
  });

  it("records each check's duration", async () => {
    const result = await runChecks(config([{ name: "A", command: "ok" }]), { interactive: false });
    expect(result.results[0].durationMs).toBeGreaterThanOrEqual(0);
  });

  describe("compact output", () => {
    it("does not stream output and prints one line for a passing check", async () => {
      await runChecks(config([{ name: "A", command: "ok" }]), { interactive: false, output: "compact" });
      expect(stdoutWrite).not.toHaveBeenCalled();
      const logged = vi.mocked(console.log).mock.calls.flat().join("\n");
      expect(logged).toContain("✔ A");
      expect(logged).not.toContain("Found 0 warnings");
    });

    it("prints the failing output, stderr included", async () => {
      await runChecks(config([{ name: "A", command: "fail" }]), { interactive: false, output: "compact" });
      const logged = vi.mocked(console.log).mock.calls.flat().join("\n");
      expect(logged).toContain("✖ A");
      expect(logged).toContain("boom");
      expect(stderrWrite).not.toHaveBeenCalled();
    });

    it("shows only the last lines of long output", async () => {
      const long = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n");
      mockSpawn.mockImplementation(() => fakeChild(1, long));
      await runChecks(config([{ name: "A", command: "x" }]), { interactive: false, output: "compact" });
      const logged = vi.mocked(console.log).mock.calls.flat().join("\n");
      expect(logged).toContain("line 100");
      expect(logged).not.toContain("line 60\n");
      expect(logged).toContain("[60 earlier lines not shown]");
    });
  });

  it("prints only a JSON report with json output", async () => {
    const result = await runChecks(
      config([
        { name: "Lint", command: "oxlint warn" },
        { name: "Build", command: "fail" },
      ]),
      { interactive: false, output: "json" },
    );
    expect(vi.mocked(console.log)).not.toHaveBeenCalled();
    const written = stdoutWrite.mock.calls.map((c) => String(c[0])).join("");
    const report: { exitCode: number; checks: { slug: string; status: string }[] } = JSON.parse(written);
    expect(report.exitCode).toBe(result.exitCode);
    expect(report.checks.map((c) => [c.slug, c.status])).toEqual([
      ["lint", "warned"],
      ["build", "failed"],
    ]);
  });

  it("saves combined stdout and stderr to the log store", async () => {
    const logs = new LogStore(join(tmpdir(), "greenly-unused"));
    // No begin(): record() finds no entry and writes nothing, but the call is still observed.
    const record = vi.spyOn(logs, "record");
    await runChecks(config([{ name: "A", command: "stderr-warn" }]), { interactive: false, logs });
    const [, input] = record.mock.calls[0];
    expect(input.status).toBe("passed");
    expect(input.output).toContain("Found 0 warnings");
    expect(input.output).toContain("MODULE_TYPELESS_PACKAGE_JSON");
  });
});
