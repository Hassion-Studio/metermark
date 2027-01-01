/**
 * The live layer: steps that spin while they run and settle into ✓/✗ lines, and progress bars that
 * redraw in place. On a TTY the current line is rewritten with `\r`; everywhere else (a pipe, the
 * scheduler's log, `--plain`) each step prints once when it finishes, so logs stay one line per event
 * and never contain an escape code.
 */
import { cursor, type Caps } from "./ansi.ts";
import { bar, fmtDuration, header as renderHeader, section as renderSection, stepLine, themeFor, type StepState, type Theme } from "./render.ts";

export interface Sink { write(s: string): void }

export interface Step {
  /** Replace the detail while running. */
  update(detail: string): void;
  /** Replace the label (e.g. "Waiting for you to confirm" → "Signed in as …") before it settles. */
  setLabel(label: string): void;
  /** Add a dim note below the step (shown when it settles). */
  note(line: string): void;
  done(detail?: string): void;
  fail(detail?: string): void;
  skip(detail?: string): void;
  warn(detail?: string): void;
}

export interface Progress {
  tick(done: number, suffix?: string): void;
  done(detail?: string): void;
  fail(detail?: string): void;
  warn(detail?: string): void;
}

export interface UI {
  theme: Theme;
  caps: Caps;
  /** True when steps animate in place. */
  live: boolean;
  header(version: string, right?: string): void;
  section(title: string): void;
  line(text?: string): void;
  lines(text: string[]): void;
  /** A settled step in one call. */
  mark(state: StepState, label: string, detail?: string, meta?: string): void;
  step(label: string, detail?: string): Step;
  progress(label: string, total: number): Progress;
  /** A spinner that leaves no line behind: the returned function clears it. Prints nothing when not live. */
  busy(label: string, detail?: string): () => void;
  /** Stop any animation and restore the cursor; safe to call twice. */
  close(): void;
}

export interface UIOptions {
  caps: Caps;
  sink?: Sink;
  /** Frame period for the spinner. */
  fps?: number;
  now?: () => number;
}

export function createUI(o: UIOptions): UI {
  const caps = o.caps;
  const theme = themeFor(caps);
  const sink: Sink = o.sink ?? { write: (s) => process.stdout.write(s) };
  const now = o.now ?? (() => Date.now());
  const live = caps.tty;
  const frameMs = Math.max(30, Math.round(1000 / (o.fps ?? 12)));

  let active: { render: (frame: number) => string; frame: number; timer: ReturnType<typeof setInterval> | null } | null = null;
  let cursorHidden = false;

  const stopAnimation = () => {
    if (active?.timer) clearInterval(active.timer);
    active = null;
  };
  const redraw = () => { if (active) sink.write(`${cursor.clearLine}${active.render(active.frame)}`); };
  const startAnimation = (render: (frame: number) => string) => {
    stopAnimation();
    if (!cursorHidden) { sink.write(cursor.hide); cursorHidden = true; }
    active = { render, frame: 0, timer: null };
    redraw();
    active.timer = setInterval(() => { if (active) { active.frame += 1; redraw(); } }, frameMs);
    active.timer.unref?.();
  };
  /** Replace the animated line with its final text (plus notes). */
  const settle = (finalLines: string[]) => {
    if (live) { stopAnimation(); sink.write(cursor.clearLine); }
    sink.write(finalLines.join("\n") + "\n");
  };
  const print = (s: string) => {
    if (live && active) { stopAnimation(); sink.write(cursor.clearLine); sink.write(s + "\n"); startAnimation(active.render); return; }
    sink.write(s + "\n");
  };

  const ui: UI = {
    theme, caps, live,
    header: (version, right) => print(renderHeader(theme, version, right)),
    section: (title) => print(renderSection(theme, title)),
    line: (text = "") => print(text ? `  ${text}` : ""),
    lines: (text) => { for (const l of text) print(l); },
    mark: (state, label, detail, meta) => print(stepLine(theme, { state, label, detail, meta })),
    step: (label, detail) => {
      const t0 = now();
      const notes: string[] = [];
      let currentLabel = label;
      let currentDetail = detail;
      let settled = false;
      const finalize = (state: StepState, d?: string) => {
        if (settled) return; settled = true;
        const meta = fmtDuration(now() - t0);
        const line = stepLine(theme, { state, label: currentLabel, detail: d ?? currentDetail, meta });
        settle([line, ...notes.map((n) => `      ${theme.s.muted(n)}`)]);
      };
      if (live) startAnimation((frame) => stepLine(theme, { state: "running", label: currentLabel, detail: currentDetail, frame }));
      return {
        update: (d) => { currentDetail = d; if (live) redraw(); },
        setLabel: (l) => { currentLabel = l; if (live) redraw(); },
        note: (n) => notes.push(n),
        done: (d) => finalize("ok", d),
        fail: (d) => finalize("fail", d),
        skip: (d) => finalize("skip", d),
        warn: (d) => finalize("warn", d),
      };
    },
    progress: (label, total) => {
      const t0 = now();
      let done = 0;
      let settled = false;
      const eta = () => {
        if (done <= 0 || total <= 0 || done >= total) return "";
        const per = (now() - t0) / done;
        return `~${fmtDuration(per * (total - done))} left`;
      };
      const render = () => bar(theme, done, total, { label, suffix: eta() });
      if (live) startAnimation(() => render());
      const finalize = (state: StepState, d?: string) => {
        if (settled) return; settled = true;
        settle([stepLine(theme, { state, label, detail: d, meta: fmtDuration(now() - t0) })]);
      };
      return {
        tick: (n) => { done = n; if (live) redraw(); },
        done: (d) => finalize("ok", d),
        fail: (d) => finalize("fail", d),
        warn: (d) => finalize("warn", d),
      };
    },
    busy: (label, detail) => {
      if (!live) return () => {};
      startAnimation((frame) => stepLine(theme, { state: "running", label, detail, frame }));
      return () => { stopAnimation(); sink.write(cursor.clearLine); };
    },
    close: () => {
      stopAnimation();
      if (cursorHidden) { sink.write(cursor.show); cursorHidden = false; }
    },
  };
  return ui;
}

/** A UI whose only output is single plain lines through `log` — what `run` uses under the scheduler. */
export function plainUI(log: (line: string) => void, caps: Caps): UI {
  const buf: string[] = [];
  const ui = createUI({ caps: { ...caps, tty: false, color: 0, links: false }, sink: { write: (s) => { buf.push(s); flush(); } } });
  const flush = () => {
    const joined = buf.join("");
    const parts = joined.split("\n");
    buf.length = 0;
    const rest = parts.pop() ?? "";
    for (const p of parts) if (p.trim()) log(p.replace(/^\s+/, ""));
    if (rest) buf.push(rest);
  };
  return ui;
}
