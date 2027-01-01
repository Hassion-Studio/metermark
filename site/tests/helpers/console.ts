/**
 * Capture everything the process would print — console.* and raw stdout/stderr writes — so a
 * test can assert that a string never reached a log line. Bun's console writes to the fd
 * directly rather than through process.stdout.write, which is why both layers are wrapped.
 */
import { format } from "node:util";

type Method = "log" | "info" | "warn" | "error" | "debug" | "trace";
const METHODS: Method[] = ["log", "info", "warn", "error", "debug", "trace"];

export interface ConsoleCapture {
  /** One entry per call, tagged with its origin (`[console.error] …`, `[stdout] …`). */
  lines: string[];
  text(): string;
  includes(needle: string): boolean;
  /** Put the original functions back. Always call this, in `finally`. */
  restore(): void;
}

export function captureConsole(opts: { passthrough?: boolean } = {}): ConsoleCapture {
  const lines: string[] = [];
  const originals = new Map<Method, (...args: unknown[]) => void>();

  for (const m of METHODS) {
    const orig = (console[m] as (...args: unknown[]) => void).bind(console);
    originals.set(m, orig);
    (console as unknown as Record<Method, (...args: unknown[]) => void>)[m] = (...args: unknown[]) => {
      lines.push(`[console.${m}] ${format(...args)}`);
      if (opts.passthrough) orig(...args);
    };
  }

  const stdoutWrite = process.stdout.write.bind(process.stdout);
  const stderrWrite = process.stderr.write.bind(process.stderr);
  const wrap = (name: string, orig: typeof stdoutWrite): typeof stdoutWrite =>
    ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      lines.push(`[${name}] ${typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")}`);
      if (opts.passthrough) return (orig as (...a: unknown[]) => boolean)(chunk, ...rest);
      const cb = rest.find((r) => typeof r === "function") as (() => void) | undefined;
      cb?.();
      return true;
    }) as typeof stdoutWrite;
  process.stdout.write = wrap("stdout", stdoutWrite);
  process.stderr.write = wrap("stderr", stderrWrite);

  return {
    lines,
    text: () => lines.join("\n"),
    includes: (needle) => lines.some((l) => l.includes(needle)),
    restore() {
      for (const [m, orig] of originals) (console as unknown as Record<Method, unknown>)[m] = orig;
      process.stdout.write = stdoutWrite;
      process.stderr.write = stderrWrite;
    },
  };
}
