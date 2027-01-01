/**
 * Terminal capabilities and ANSI styling, with nothing else in the way. Every style is a function of
 * a `Caps` value so the same code renders truecolor on a modern terminal, 256-color where that is all
 * there is, and plain text under `NO_COLOR`, `TERM=dumb`, a pipe, or `--plain`.
 */

export interface Caps {
  /** 0 none · 1 sixteen colors · 2 256 colors · 3 truecolor */
  color: 0 | 1 | 2 | 3;
  /** Unicode symbols and box drawing; false falls back to ASCII. */
  unicode: boolean;
  /** Live redraw (spinners, progress bars) is only possible on a TTY. */
  tty: boolean;
  /** OSC 8 hyperlinks. */
  links: boolean;
  columns: number;
}

export interface CapsEnv {
  env?: NodeJS.ProcessEnv;
  isTTY?: boolean;
  columns?: number;
  argv?: string[];
  platform?: string;
}

/** Detect once from the environment; tests pass their own. */
export function detectCaps(o: CapsEnv = {}): Caps {
  const env = o.env ?? process.env;
  const argv = o.argv ?? process.argv;
  const platform = o.platform ?? process.platform;
  const tty = o.isTTY ?? Boolean(process.stdout.isTTY);
  const plain = argv.includes("--plain") || env.NO_COLOR !== undefined || env.TERM === "dumb" || env.METERMARK_PLAIN === "1";
  const forced = env.FORCE_COLOR;
  // Windows sets no TERM. Windows Terminal (WT_SESSION), ConEmu (ConEmuANSI=ON), VS Code's terminal
  // (TERM_PROGRAM) and anything that does set TERM render ANSI; a bare conhost may not, so it gets plain text.
  const windowsAnsi = platform !== "win32" || Boolean(env.WT_SESSION) || env.ConEmuANSI === "ON" || Boolean(env.TERM_PROGRAM) || Boolean(env.TERM);
  let color: Caps["color"] = 0;
  if (!plain && ((tty && windowsAnsi) || (forced !== undefined && forced !== "0"))) {
    if (forced === "3" || /truecolor|24bit/i.test(env.COLORTERM ?? "") || /-direct$/.test(env.TERM ?? "") || env.WT_SESSION) color = 3;
    else if (forced === "2" || /256color/.test(env.TERM ?? "") || env.ConEmuANSI === "ON") color = 2;
    else color = 1;
  }
  const lang = `${env.LC_ALL ?? ""} ${env.LC_CTYPE ?? ""} ${env.LANG ?? ""}`;
  const unicode = !argv.includes("--ascii") && env.METERMARK_ASCII !== "1" && env.TERM !== "dumb"
    && (/utf-?8/i.test(lang) || platform === "darwin" || Boolean(env.WT_SESSION));
  const columns = o.columns ?? (tty && process.stdout.columns ? process.stdout.columns : Number(env.COLUMNS) || 80);
  // Apple's Terminal.app prints OSC 8 as garbage; every other common terminal renders it.
  const links = color > 0 && tty && env.TERM_PROGRAM !== "Apple_Terminal";
  return { color, unicode, tty, links, columns: Math.max(40, columns) };
}

export const PLAIN: Caps = { color: 0, unicode: false, tty: false, links: false, columns: 80 };

/** Brand indigo (#3b3ff2) and the rest of the palette, by capability. */
const PALETTE = {
  brand: { rgb: [59, 63, 242], x256: 63, x16: 94 },
  ok: { rgb: [46, 184, 122], x256: 36, x16: 32 },
  warn: { rgb: [224, 154, 43], x256: 214, x16: 33 },
  err: { rgb: [224, 75, 75], x256: 203, x16: 31 },
  muted: { rgb: [138, 138, 148], x256: 245, x16: 90 },
} as const;
export type Tone = keyof typeof PALETTE;

const ESC = "\u001b";
const CSI = `${ESC}[`;
const OSC = `${ESC}]`;
const ST = `${ESC}\\`;
const sgr = (open: string, close: string) => (s: string) => `${CSI}${open}m${s}${CSI}${close}m`;

export interface Style {
  caps: Caps;
  bold(s: string): string;
  dim(s: string): string;
  italic(s: string): string;
  underline(s: string): string;
  inverse(s: string): string;
  tone(t: Tone, s: string): string;
  /** White text on a toned background (the sign-in code). */
  badge(t: Tone, s: string): string;
  brand(s: string): string;
  ok(s: string): string;
  warn(s: string): string;
  err(s: string): string;
  muted(s: string): string;
  /** OSC 8 hyperlink when the terminal renders them, otherwise the text with the URL beside it. */
  link(url: string, text?: string): string;
}

function fgCode(t: Tone, c: Caps): string {
  const p = PALETTE[t];
  if (c.color >= 3) return `38;2;${p.rgb[0]};${p.rgb[1]};${p.rgb[2]}`;
  if (c.color === 2) return `38;5;${p.x256}`;
  return String(p.x16);
}
function bgCode(t: Tone, c: Caps): string {
  const p = PALETTE[t];
  if (c.color >= 3) return `48;2;${p.rgb[0]};${p.rgb[1]};${p.rgb[2]}`;
  if (c.color === 2) return `48;5;${p.x256}`;
  return String(p.x16 + 10);
}

export function styleFor(caps: Caps): Style {
  const id = (s: string) => s;
  const on = caps.color > 0;
  const tone = (t: Tone, s: string) => (on ? sgr(fgCode(t, caps), "39")(s) : s);
  return {
    caps,
    bold: on ? sgr("1", "22") : id,
    dim: on ? sgr("2", "22") : id,
    italic: on ? sgr("3", "23") : id,
    underline: on ? sgr("4", "24") : id,
    inverse: on ? sgr("7", "27") : id,
    tone,
    badge: (t, s) => (on ? `${CSI}${bgCode(t, caps)};1;97m ${s} ${CSI}0m` : `[ ${s} ]`),
    brand: (s) => tone("brand", s),
    ok: (s) => tone("ok", s),
    warn: (s) => tone("warn", s),
    err: (s) => tone("err", s),
    muted: (s) => tone("muted", s),
    link: (url, text) => {
      const label = text ?? url;
      if (caps.links) return `${OSC}8;;${url}${ST}${sgr("4", "24")(label)}${OSC}8;;${ST}`;
      if (text && text !== url) return `${label} ${on ? sgr("2", "22")(`(${url})`) : `(${url})`}`;
      return url;
    },
  };
}

// OSC 8 open/close sequences and SGR sequences — the only escapes this module emits.
const ANSI_RE = /\u001b\]8;;[^\u001b]*\u001b(?:\u0007|\\)|\u001b\[[0-9;]*m/g;
const TOKEN_RE = /\u001b\]8;;[^\u001b]*\u001b(?:\u0007|\\)|\u001b\[[0-9;]*m|[\s\S]/gu;

/** Remove every escape sequence this module can emit (SGR and OSC 8). */
export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, "");
}

/** Terminal cell width of a string: escapes count for nothing, wide East-Asian glyphs for two. */
export function visibleWidth(s: string): number {
  let w = 0;
  for (const ch of stripAnsi(s)) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) continue;
    if (cp >= 0x300 && cp <= 0x36f) continue; // combining marks
    const wide = cp >= 0x1100 && (
      cp <= 0x115f || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff)
      || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1faff)
    );
    w += wide ? 2 : 1;
  }
  return w;
}

/** Cut to `max` cells, ending with an ellipsis, without splitting an escape sequence. */
export function truncate(s: string, max: number, ellipsis = "…"): string {
  if (visibleWidth(s) <= max) return s;
  const e = visibleWidth(ellipsis);
  if (max <= e) return ellipsis.slice(0, Math.max(0, max));
  const tokens = s.match(TOKEN_RE) ?? [];
  let out = "", w = 0;
  for (const t of tokens) {
    if (t.startsWith(ESC)) { out += t; continue; }
    const cw = visibleWidth(t);
    if (w + cw > max - e) break;
    out += t; w += cw;
  }
  return out + ellipsis;
}

export function padEnd(s: string, width: number): string {
  const w = visibleWidth(s);
  return w >= width ? s : s + " ".repeat(width - w);
}
export function padStart(s: string, width: number): string {
  const w = visibleWidth(s);
  return w >= width ? s : " ".repeat(width - w) + s;
}

/** Cursor and line control used by the live renderer. */
export const cursor = {
  hide: `${CSI}?25l`,
  show: `${CSI}?25h`,
  clearLine: `\r${CSI}2K`,
};
