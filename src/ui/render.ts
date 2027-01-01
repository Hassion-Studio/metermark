/**
 * Pure renderers: every function returns a string (no side effects), so the same code draws the
 * live terminal, the `--plain` output, and the strings the tests pin. Widths come from `Caps.columns`.
 */
import { padEnd, padStart, styleFor, truncate, visibleWidth, type Caps, type Style } from "./ansi.ts";
import { symbolsFor, type Symbols } from "./symbols.ts";

export const INDENT = "  ";

export interface Theme { caps: Caps; s: Style; sym: Symbols }

export function themeFor(caps: Caps): Theme {
  return { caps, s: styleFor(caps), sym: symbolsFor(caps.unicode) };
}

/** `◆ Metermark 0.1.0   mm.example.com` */
export function header(t: Theme, version: string, right?: string): string {
  const left = `${t.s.brand(t.sym.mark)} ${t.s.bold("Metermark")} ${t.s.muted(version)}`;
  return right ? `${left}${INDENT}${t.s.muted(right)}` : left;
}

/** A section title with a rule that fills the line. */
export function section(t: Theme, title: string): string {
  const label = t.s.bold(title);
  const w = Math.max(0, Math.min(t.caps.columns, 100) - visibleWidth(title) - 3);
  return `\n${label} ${t.s.muted(t.sym.rule.repeat(w))}`;
}

export type StepState = "running" | "ok" | "fail" | "skip" | "warn" | "pending";

export interface StepView {
  state: StepState;
  label: string;
  detail?: string;
  /** Rendered dim and right-aligned. */
  meta?: string;
  frame?: number;
}

export function fmtDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  const m = Math.floor(ms / 60_000), s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${s.toString().padStart(2, "0")}s`;
}

export function fmtInt(n: number): string {
  return n.toLocaleString("en-US");
}

/** `  ✓ Signed in as dana@… · unlimited labels        1.2s` — the meta hugs the right edge when there is room. */
export function stepLine(t: Theme, v: StepView): string {
  const icon = v.state === "ok" ? t.s.ok(t.sym.ok)
    : v.state === "fail" ? t.s.err(t.sym.fail)
    : v.state === "warn" ? t.s.warn(t.sym.warn)
    : v.state === "skip" ? t.s.muted(t.sym.skip)
    : v.state === "pending" ? t.s.muted(t.sym.pending)
    : t.s.brand(t.sym.spinner[(v.frame ?? 0) % t.sym.spinner.length]);
  const label = v.state === "fail" ? t.s.err(v.label) : v.state === "skip" || v.state === "pending" ? t.s.muted(v.label) : v.label;
  const body = v.detail ? `${label} ${t.s.muted(t.sym.dot)} ${v.state === "fail" ? t.s.err(v.detail) : t.s.muted(v.detail)}` : label;
  const left = `${INDENT}${icon} ${body}`;
  if (!v.meta) return left;
  const meta = t.s.muted(v.meta);
  const width = Math.min(t.caps.columns, 100);
  const gap = width - visibleWidth(left) - visibleWidth(meta);
  return gap >= 2 ? `${left}${" ".repeat(gap)}${meta}` : `${left} ${meta}`;
}

/** `  ████████░░░░░░░░  12/20 · ~4s left` */
export function bar(t: Theme, done: number, total: number, o: { width?: number; label?: string; suffix?: string } = {}): string {
  const width = Math.max(8, o.width ?? 24);
  const ratio = total > 0 ? Math.min(1, Math.max(0, done / total)) : 0;
  const full = Math.round(ratio * width);
  const filled = t.s.brand(t.sym.barFull.repeat(full));
  const empty = t.s.muted(t.sym.barEmpty.repeat(width - full));
  const count = total > 0 ? `${fmtInt(done)}/${fmtInt(total)}` : fmtInt(done);
  const parts = [o.label ? t.s.bold(o.label) : null, `${filled}${empty}`, t.s.muted(count), o.suffix ? t.s.muted(o.suffix) : null].filter(Boolean);
  return `${INDENT}${parts.join("  ")}`;
}

export interface Column {
  key: string;
  title: string;
  align?: "left" | "right";
  /** Preferred width; shrinks first when the terminal is narrow. */
  min?: number;
  /** Never truncate below this. */
  flex?: boolean;
}

/** Aligned rows with a dim header; the flex column absorbs what is left and truncates with an ellipsis. */
export function table(t: Theme, columns: Column[], rows: Record<string, string>[], o: { width?: number; indent?: string } = {}): string[] {
  const indent = o.indent ?? INDENT;
  const total = Math.min(o.width ?? t.caps.columns, 120) - visibleWidth(indent);
  const gap = 2;
  const natural = columns.map((c) => Math.max(visibleWidth(c.title), ...rows.map((r) => visibleWidth(r[c.key] ?? "")), c.min ?? 0));
  const widths = [...natural];
  let excess = widths.reduce((a, b) => a + b, 0) + gap * (columns.length - 1) - total;
  if (excess > 0) {
    // shrink the flex column first, then the widest ones, never below 6 cells
    const order = columns.map((c, i) => i).sort((a, b) => (columns[b].flex ? 1 : 0) - (columns[a].flex ? 1 : 0) || widths[b] - widths[a]);
    for (const i of order) {
      if (excess <= 0) break;
      const take = Math.min(excess, Math.max(0, widths[i] - 6));
      widths[i] -= take; excess -= take;
    }
  }
  const cell = (c: Column, i: number, v: string, head: boolean) => {
    const text = truncate(v, widths[i], t.sym.ellipsis);
    const last = i === columns.length - 1 && c.align !== "right"; // no trailing spaces on the line
    const padded = c.align === "right" ? padStart(text, widths[i]) : last ? text : padEnd(text, widths[i]);
    return head ? t.s.muted(padded) : padded;
  };
  const lines = [indent + columns.map((c, i) => cell(c, i, c.title, true)).join(" ".repeat(gap))];
  for (const r of rows) lines.push(indent + columns.map((c, i) => cell(c, i, r[c.key] ?? "", false)).join(" ".repeat(gap)));
  return lines;
}

/** Wrap plain text to a width on word boundaries; existing newlines are kept. */
export function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const word of para.split(/\s+/).filter(Boolean)) {
      if (!line) { line = word; continue; }
      if (visibleWidth(line) + 1 + visibleWidth(word) > width) { out.push(line); line = word; }
      else line += ` ${word}`;
    }
    out.push(line);
  }
  return out;
}

/** A rounded box around lines, with an optional title in the top rule. Long lines wrap; escapes are preserved on unbroken lines. */
export function box(t: Theme, lines: string[], o: { title?: string; width?: number; tone?: "brand" | "ok" | "err" | "warn" | "muted"; indent?: string } = {}): string[] {
  const indent = o.indent ?? INDENT;
  const avail = Math.min(o.width ?? t.caps.columns, 100) - visibleWidth(indent);
  const inner = Math.max(20, avail - 4);
  const body = lines.flatMap((l) => (visibleWidth(l) > inner ? wrap(l, inner) : [l]));
  const edge = (s: string) => (o.tone ? t.s.tone(o.tone, s) : t.s.muted(s));
  const title = o.title ? ` ${t.s.bold(o.title)} ` : "";
  const topLen = Math.max(0, inner + 2 - visibleWidth(title) - 1);
  const top = `${indent}${edge(t.sym.boxTL + t.sym.boxH)}${title}${edge(t.sym.boxH.repeat(topLen) + t.sym.boxTR)}`;
  const bottom = `${indent}${edge(t.sym.boxBL + t.sym.boxH.repeat(inner + 2) + t.sym.boxBR)}`;
  const rows = body.map((l) => `${indent}${edge(t.sym.boxV)} ${padEnd(l, inner)} ${edge(t.sym.boxV)}`);
  return [top, ...rows, bottom];
}

/** `  label   value` pairs with the labels aligned. */
export function keyValues(t: Theme, pairs: [string, string][], o: { indent?: string } = {}): string[] {
  const indent = o.indent ?? INDENT;
  const w = Math.max(...pairs.map(([k]) => visibleWidth(k)));
  return pairs.map(([k, v]) => `${indent}${t.s.muted(padEnd(k, w))}  ${v}`);
}

/** The quota line: a small bar plus "20/50 labels used this month". */
export function quotaLine(t: Theme, used: number, limit: number | null, resetsOn?: string): string {
  if (limit == null) return `${t.s.bold(fmtInt(used))} labels this month ${t.s.muted(`${t.sym.dot} unlimited`)}`;
  const width = 12;
  const ratio = Math.min(1, used / Math.max(1, limit));
  const full = Math.round(ratio * width);
  const tone = ratio >= 1 ? "err" : ratio >= 0.8 ? "warn" : "brand";
  const b = t.s.tone(tone, t.sym.barFull.repeat(full)) + t.s.muted(t.sym.barEmpty.repeat(width - full));
  const tail = resetsOn ? ` ${t.s.muted(`${t.sym.dot} resets ${resetsOn}`)}` : "";
  return `${b} ${t.s.bold(`${fmtInt(used)}/${fmtInt(limit)}`)} ${t.s.muted("labels used this month")}${tail}`;
}

export const fmtDay = (iso: string | null | undefined): string => {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? iso : new Date(ms).toISOString().slice(0, 10);
};

/** "3 minutes ago" / "in 12 minutes" for a status panel; falls back to the ISO date when far away. */
export function fmtRelative(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "never";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const diff = ms - now;
  const abs = Math.abs(diff);
  const unit = abs < 60_000 ? [Math.round(abs / 1000), "second"] : abs < 3_600_000 ? [Math.round(abs / 60_000), "minute"] : abs < 86_400_000 ? [Math.round(abs / 3_600_000), "hour"] : [Math.round(abs / 86_400_000), "day"];
  if (abs >= 14 * 86_400_000) return new Date(ms).toISOString().slice(0, 10);
  const n = unit[0] as number, u = unit[1] as string;
  const phrase = `${n} ${u}${n === 1 ? "" : "s"}`;
  return diff < 0 ? `${phrase} ago` : `in ${phrase}`;
}
