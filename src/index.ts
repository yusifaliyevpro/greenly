export { defineConfig } from "./lib/define-config";
export { loadConfig, runChecks } from "./lib/api";
export type { RunChecksOptions } from "./lib/api";
export type { CheckResult, CheckStatus, RunResult, WarnReason } from "./lib/runner";
export type { RunDiff } from "./lib/logs";
export type {
  CheckContext,
  CheckEnvironment,
  CommandFn,
  EnvironmentInfo,
  GreenlyCheck,
  GreenlyConfig,
  OnFailContext,
  OnFailFn,
} from "./lib/types";
