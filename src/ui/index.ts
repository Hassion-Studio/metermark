/**
 * The agent's terminal UI, in three layers:
 *
 *   ansi.ts     capabilities (truecolor / 256 / none, unicode, TTY, OSC 8) and the styling primitives
 *   render.ts   pure renderers: header, sections, step lines, bars, tables, boxes, key/value blocks
 *   live.ts     steps that spin and settle, bars that redraw, and the plain fallback for logs
 *
 * `uiFor()` picks the right mode for the current process: animated on a TTY, one line per event when
 * piped, `--plain`, `NO_COLOR`, or `TERM=dumb`. Nothing here ever receives prompt content.
 */
export { detectCaps, styleFor, stripAnsi, visibleWidth, truncate, padEnd, padStart, PLAIN, type Caps, type Style, type Tone } from "./ansi.ts";
export { symbolsFor, UNICODE, ASCII, type Symbols } from "./symbols.ts";
export {
  themeFor, header, section, stepLine, bar, table, box, wrap, keyValues, quotaLine, fmtDuration, fmtInt, fmtDay, fmtRelative, INDENT,
  type Theme, type StepState, type StepView, type Column,
} from "./render.ts";
export { createUI, plainUI, type UI, type Step, type Progress, type Sink } from "./live.ts";

import { detectCaps, type Caps } from "./ansi.ts";
import { createUI, type UI } from "./live.ts";

let shared: UI | null = null;

/** The process-wide UI; created on first use from the real terminal. */
export function uiFor(caps: Caps = detectCaps()): UI {
  if (!shared) {
    shared = createUI({ caps });
    const restore = () => shared?.close();
    process.on("exit", restore);
    process.on("SIGINT", () => { restore(); process.exit(130); });
  }
  return shared;
}
