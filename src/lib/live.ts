/** Lines kept at the bottom of the terminal, below everything printed with `printAbove`. */
let lines: string[] = [];
/** How many lines are on screen now. */
let drawn = 0;

function erase(): void {
  if (drawn > 0) process.stdout.write(`\x1b[${drawn}A\x1b[0J`);
  drawn = 0;
}

function draw(): void {
  if (lines.length === 0) return;
  // A wrapped or scrolled-off line can't be erased again, so stay inside the window.
  const columns = process.stdout.columns || 80;
  const rows = process.stdout.rows || 24;
  const visible = lines.slice(0, Math.max(1, rows - 1)).map((line) => line.slice(0, Math.max(1, columns - 1)));
  process.stdout.write(visible.join("\n") + "\n");
  drawn = visible.length;
}

/** Whether the terminal can erase lines. */
export function canRedraw(env: NodeJS.ProcessEnv, isTTY: boolean): boolean {
  return isTTY && env.TERM !== "dumb";
}

/** Replace the live lines. They are cut to the window's width, so pass them without ANSI codes. */
export function setLiveLines(next: string[]): void {
  erase();
  lines = next;
  draw();
}

/** Print something as usual, keeping the live lines below it. */
export function printAbove(print: () => void): void {
  erase();
  print();
  draw();
}
