import { AsyncLocalStorage } from "node:async_hooks";

export type OutputStream = "stdout" | "stderr";
export type OutputSink = (chunk: Buffer, stream: OutputStream) => void;

const sinks = new AsyncLocalStorage<OutputSink>();
let active = 0;
let restore = (): void => {};

/** Send `process[stream].write` calls made inside a capture to its sink. Other calls pass through. */
function patch(stream: OutputStream): () => void {
  const target = process[stream];
  // oxlint-disable-next-line typescript/unbound-method -- always called with its stream
  const original = target.write;
  const write = (chunk: string | Uint8Array, encoding?: unknown, callback?: unknown): boolean => {
    const sink = sinks.getStore();
    if (!sink) return Reflect.apply(original, target, [chunk, encoding, callback]);
    const textEncoding = typeof encoding === "string" && Buffer.isEncoding(encoding) ? encoding : "utf8";
    sink(typeof chunk === "string" ? Buffer.from(chunk, textEncoding) : Buffer.from(chunk), stream);
    const done = typeof encoding === "function" ? encoding : callback;
    if (typeof done === "function") process.nextTick(() => Reflect.apply(done, undefined, []));
    return true;
  };
  target.write = write;
  return () => {
    target.write = original;
  };
}

/**
 * Run `fn` with everything it prints (`console.log`, `process.stdout.write`)
 * sent to `sink`. Parallel captures stay separate.
 */
export async function captureOutput<T>(sink: OutputSink, fn: () => T | Promise<T>): Promise<T> {
  if (active++ === 0) {
    const undo = [patch("stdout"), patch("stderr")];
    restore = () => {
      for (const step of undo) step();
    };
  }
  try {
    return await sinks.run(sink, async () => fn());
  } finally {
    if (--active === 0) restore();
  }
}

/** Write to the real terminal from inside a capture. */
export function writeThrough(chunk: Buffer, stream: OutputStream): void {
  sinks.exit(() => process[stream].write(chunk));
}
