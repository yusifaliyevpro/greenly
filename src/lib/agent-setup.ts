export const AGENTS_FILE = "AGENTS.md";
export const SECTION_START = "<!-- greenly:start -->";
const SECTION_END = "<!-- greenly:end -->";

/** What an agent needs to know about greenly, for AGENTS.md. `command`: how the project runs it. */
export function agentsSection(command: string): string {
  const all = command.replace(/ --$/, "");
  return `${SECTION_START}

## Checks (greenly)

- Run \`${all}\` to verify changes. It runs every check in \`greenly.config.*\` (types, format, lint, tests, ...).
- Run only the checks you need while working: \`${command} <check_name>...\`. \`${command} --list\` shows the names.
- After fixing failures, run \`${command} --failed\`. Add \`--yes\` to apply the available fixers.
- Read the output as is, without \`tail\` or \`head\`: it is already short. Full logs are in \`node_modules/.cache/greenly/logs/<check_name>.log\`.
- \`${command} logs\` shows the last results and whether files changed since, without running anything.

${SECTION_END}`;
}

/** `content` (an AGENTS.md) with the greenly section added, or replaced when it is already there. */
export function withAgentsSection(content: string, command: string): string {
  const section = agentsSection(command);
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const start = content.indexOf(SECTION_START);
  const end = content.indexOf(SECTION_END);
  const block = section.replaceAll("\n", eol);
  if (start !== -1 && end > start) return content.slice(0, start) + block + content.slice(end + SECTION_END.length);
  const before = content.trim() === "" ? `# ${AGENTS_FILE}` : content.trimEnd();
  return `${before}${eol}${eol}${block}${eol}`;
}

/** Called directly with node: a package manager could print its own lines into the hook's JSON. */
const STOP_HOOK = {
  type: "command",
  command: "node",
  args: ["${CLAUDE_PROJECT_DIR}/node_modules/greenly/dist/cli.js", "stop-hook"],
  timeout: 600,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Claude Code settings with greenly's Stop hook added. The same object when it
 * is already there, `undefined` when the settings have an unexpected shape.
 */
export function withStopHook(settings: Record<string, unknown>): Record<string, unknown> | undefined {
  const hooks = settings.hooks ?? {};
  if (!isRecord(hooks)) return undefined;
  const stop: unknown = hooks.Stop ?? [];
  if (!Array.isArray(stop)) return undefined;
  const text = JSON.stringify(stop);
  if (text.includes("greenly") && text.includes("stop-hook")) return settings;
  return { ...settings, hooks: { ...hooks, Stop: [...stop, { hooks: [STOP_HOOK] }] } };
}
