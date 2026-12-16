import { build } from "tsdown";

/** Where the tests find the CLI. Inside the project, so its `jiti` import resolves. */
export const TEST_CLI_DIR = "node_modules/.cache/greenly-test-cli";

/** Build the CLI from source once per test run: starting it through jiti takes several times longer. */
export default async function setup(): Promise<void> {
  await build({
    config: false,
    entry: { cli: "src/cli.ts" },
    format: "esm",
    platform: "node",
    outDir: TEST_CLI_DIR,
    dts: false,
    logLevel: "silent",
    deps: { onlyBundle: false },
    outputOptions: { entryFileNames: "cli.js", codeSplitting: false },
  });
}
