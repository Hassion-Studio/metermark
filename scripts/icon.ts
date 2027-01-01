#!/usr/bin/env bun
/**
 * bun run icon [--force]
 *
 * Draws the app icon from geometry — no source bitmap, no renderer to install — and writes
 * src/assets/Metermark.icns (macOS) and src/assets/Metermark.ico (Windows). The .icns is embedded in
 * the agent binary (src/bundle.ts) so `metermark setup` can write ~/Applications/Metermark.app, and
 * scripts/pkg.ts puts it in the signed bundle; the .ico is stamped into the Windows build
 * (`bun build --windows-icon`, scripts/release.ts) and used by the MSI. Both files are committed so a
 * checkout builds anywhere; the release script rebuilds them when missing (or with --icon).
 *
 * Why it is drawn here rather than resized from site/public/brand/mark-512.png: macOS wants every
 * rep up to 1024 px, and it does not mask third-party icons — the artwork itself has to sit on Apple's
 * grid (a 1024 canvas, an 824 px body centred with 100 px margins, continuous-curvature corners, a
 * soft shadow below). The mark is full-bleed with plain circular corners, so resized it rendered
 * larger than every neighbour in Login Items, with visibly different corners, and its 1024 rep was an
 * upscale of 512. The mark's bars are drawn from the same 32-unit grid as site/public/brand/mark.svg,
 * centred in the body, and snapped to whole pixels at 16–64 px so the small reps stay crisp.
 *
 * Rasterising is exact horizontally and 16× supersampled vertically per shape (every shape is convex,
 * so a scanline crosses it once); the shadow is a separable Gaussian of the body's coverage.
 */
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
export const ICON_OUT = join(ROOT, "src", "assets", "Metermark.icns");
export const ICO_OUT = join(ROOT, "src", "assets", "Metermark.ico");

/** Every rep an .iconset holds: icon_<n>x<n>.png and icon_<n>x<n>@2x.png for each n. */
export const ICNS_SIZES = [16, 32, 128, 256, 512] as const;
/** Windows picks from these for the taskbar, Explorer and the Start menu; 256 is stored PNG-compressed. */
export const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256] as const;

// ---------- brand ----------

const BODY_TOP = [0x17, 0x16, 0x1a] as const; // a breath lighter at the top, for depth on dark backgrounds
const BODY_BOTTOM = [0x07, 0x06, 0x07] as const; // #070607, the mark's body
const WHITE = [0xff, 0xff, 0xff] as const;
const INDIGO = [0x3b, 0x3f, 0xf2] as const; // #3b3ff2

/** The mark's bars on its 32-unit grid (site/public/brand/mark.svg): x, top, height; all 3 units wide. */
const BARS: { x: number; y: number; h: number; color: readonly [number, number, number] }[] = [
  { x: 7, y: 17, h: 8, color: WHITE },
  { x: 13, y: 12, h: 13, color: WHITE },
  { x: 19, y: 7, h: 18, color: INDIGO },
  { x: 25, y: 14, h: 11, color: WHITE },
];
const BAR_W = 3;
const PITCH = 6; // bar + gap

// ---------- geometry ----------

export type Style = "macos" | "windows";

interface Rect { x: number; y: number; w: number; h: number }

/** Apple's grid, in fractions of the canvas: an 824/1024 body with corner radius 185.4/1024; shadow 10 px down, σ 12 px at 1024. */
export const MACOS_GRID = { body: 824 / 1024, radius: 0.225, shadowY: 10 / 1024, shadowSigma: 12 / 1024, shadowOpacity: 0.36 } as const;
/** Windows draws icons edge to edge; a modest continuous corner and no shadow. */
export const WINDOWS_GRID = { body: 1, radius: 0.16, shadowY: 0, shadowSigma: 0, shadowOpacity: 0 } as const;

/**
 * The continuous-curvature ("squircle") corner Apple uses, as three cubic Béziers from PaintCode's
 * reverse-engineering of UIBezierPath's rounded rect. Points are (inset from the side, depth from the
 * top) in units of the radius; the curve starts 1.5287 r from the corner, where a circle would start at 1 r.
 */
const CORNER: [number, number][][] = [
  [[1.52866483, 0], [1.08849323, 0], [0.86840689, 0], [0.63149399, 0.074911]],
  [[0.63149399, 0.074911], [0.37282392, 0.16905899], [0.16906001, 0.37282401], [0.074911, 0.63149399]],
  [[0.074911, 0.63149399], [0, 0.86840701], [0, 1.08849299], [0, 1.52866483]],
];
export const CORNER_EXTENT = 1.52866483;

const bez = (p: number[], t: number) => (1 - t) ** 3 * p[0] + 3 * (1 - t) ** 2 * t * p[1] + 3 * (1 - t) * t ** 2 * p[2] + t ** 3 * p[3];

/** The corner flattened to (depth, inset) pairs, depth increasing, in units of r. */
const CORNER_POLY: [number, number][] = (() => {
  const pts: [number, number][] = [];
  for (const seg of CORNER) {
    const xs = seg.map((p) => p[0]);
    const ys = seg.map((p) => p[1]);
    for (let i = pts.length ? 1 : 0; i <= 256; i++) pts.push([bez(ys, i / 256), bez(xs, i / 256)]);
  }
  return pts;
})();

/** How far in from the side the corner curve is at `depth` (both in units of r). */
export function cornerInset(depth: number): number {
  if (depth <= 0) return CORNER_EXTENT;
  if (depth >= CORNER_EXTENT) return 0;
  let lo = 0, hi = CORNER_POLY.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (CORNER_POLY[mid][0] <= depth) lo = mid; else hi = mid; }
  const [d0, i0] = CORNER_POLY[lo], [d1, i1] = CORNER_POLY[hi];
  return d1 === d0 ? i0 : i0 + ((depth - d0) / (d1 - d0)) * (i1 - i0);
}

/** A convex shape is its horizontal extent on each scanline. */
type Span = (y: number) => [number, number] | null;

function squircle(b: Rect, r: number): Span {
  return (y) => {
    const d = Math.min(y - b.y, b.y + b.h - y);
    if (d < 0) return null;
    const inset = d < CORNER_EXTENT * r ? cornerInset(d / r) * r : 0;
    return [b.x + inset, b.x + b.w - inset];
  };
}

function stadium(b: Rect): Span {
  const rr = b.w / 2;
  return (y) => {
    const d = Math.min(y - b.y, b.y + b.h - y);
    if (d < 0) return null;
    const dx = d >= rr ? 0 : rr - Math.sqrt(rr * rr - (rr - d) * (rr - d));
    return [b.x + dx, b.x + b.w - dx];
  };
}

/** Per-pixel coverage (0–1) of a convex shape: exact across x, `ss` samples down each pixel. */
function coverage(size: number, span: Span, ss = 16): Float32Array {
  const out = new Float32Array(size * size);
  for (let py = 0; py < size; py++) {
    for (let s = 0; s < ss; s++) {
      const e = span(py + (s + 0.5) / ss);
      if (!e) continue;
      const xl = Math.max(0, e[0]), xr = Math.min(size, e[1]);
      if (xr <= xl) continue;
      for (let px = Math.floor(xl); px < Math.ceil(xr); px++) {
        const o = Math.min(px + 1, xr) - Math.max(px, xl);
        if (o > 0) out[py * size + px] += o / ss;
      }
    }
  }
  return out;
}

/** Separable Gaussian blur of a coverage map, shifted down by `dy` pixels. */
function shadowOf(mask: Float32Array, size: number, sigma: number, dy: number): Float32Array {
  const rad = Math.max(1, Math.ceil(sigma * 3));
  const k = new Float32Array(rad * 2 + 1);
  let sum = 0;
  for (let i = -rad; i <= rad; i++) { k[i + rad] = Math.exp(-(i * i) / (2 * sigma * sigma)); sum += k[i + rad]; }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  const tmp = new Float32Array(size * size);
  const out = new Float32Array(size * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let a = 0;
    for (let i = -rad; i <= rad; i++) { const xx = x + i; if (xx >= 0 && xx < size) a += mask[y * size + xx] * k[i + rad]; }
    tmp[y * size + x] = a;
  }
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let a = 0;
    const sy = y - dy;
    for (let i = -rad; i <= rad; i++) {
      const yy = sy + i;
      const y0 = Math.floor(yy), f = yy - y0; // fractional shift: linear between rows
      const v0 = y0 >= 0 && y0 < size ? tmp[y0 * size + x] : 0;
      const v1 = y0 + 1 >= 0 && y0 + 1 < size ? tmp[(y0 + 1) * size + x] : 0;
      a += (v0 * (1 - f) + v1 * f) * k[i + rad];
    }
    out[y * size + x] = a;
  }
  return out;
}

/** The bars in pixels. At 64 px and below every edge lands on a whole pixel, the pitch kept even, so they stay sharp. */
export function barRects(size: number, body: Rect): Rect[] {
  const unit = body.w / 32;
  const cx = body.x + body.w / 2;
  const glyphW = (BARS.length - 1) * PITCH + BAR_W; // 21 units, centred in the body (the mark's own glyph sits 1.5 units right)
  const bottom = body.y + 25 * unit;
  if (size > 64) {
    const x0 = cx - (glyphW * unit) / 2;
    return BARS.map((b, i) => ({ x: x0 + i * PITCH * unit, y: body.y + b.y * unit, w: BAR_W * unit, h: b.h * unit }));
  }
  const pitch = Math.max(2, Math.round(PITCH * unit));
  const w = Math.max(1, Math.round(pitch / 2));
  const total = (BARS.length - 1) * pitch + w;
  const x0 = Math.round(cx - total / 2);
  const yb = Math.round(bottom);
  return BARS.map((b, i) => {
    const h = Math.max(w, Math.round(b.h * unit));
    return { x: x0 + i * pitch, y: yb - h, w, h };
  });
}

/**
 * The body in pixels. macOS: Apple's own reps (measured from the system apps' .icns) use a 1/16
 * margin at 16 and 32 px — a 14 and 28 px body, larger than the grid, so the tiny reps read — and
 * the grid's 100/1024 margin rounded down to a whole pixel from 64 up (12 px at 128, 25 at 256).
 */
export function bodyRect(size: number, style: Style): Rect {
  if (style === "windows") return { x: 0, y: 0, w: size, h: size };
  const m = size <= 32 ? size / 16 : Math.floor((size * (1 - MACOS_GRID.body)) / 2);
  return { x: m, y: m, w: size - 2 * m, h: size - 2 * m };
}

/** The icon at `size` px as straight (non-premultiplied) RGBA. */
export function renderIcon(size: number, style: Style = "macos"): Uint8Array {
  const g = style === "macos" ? MACOS_GRID : WINDOWS_GRID;
  const body = bodyRect(size, style);
  const bodyMask = coverage(size, squircle(body, body.w * g.radius), size >= 256 ? 8 : 16);
  // premultiplied float canvas
  const R = new Float32Array(size * size), G = new Float32Array(size * size), B = new Float32Array(size * size), A = new Float32Array(size * size);
  const paint = (mask: Float32Array, color: (y: number) => readonly [number, number, number], opacity = 1) => {
    for (let y = 0; y < size; y++) {
      const c = color(y);
      for (let x = 0; x < size; x++) {
        const i = y * size + x;
        const a = Math.min(1, mask[i]) * opacity;
        if (a <= 0) continue;
        R[i] = c[0] / 255 * a + R[i] * (1 - a);
        G[i] = c[1] / 255 * a + G[i] * (1 - a);
        B[i] = c[2] / 255 * a + B[i] * (1 - a);
        A[i] = a + A[i] * (1 - a);
      }
    }
  };
  // Apple's small reps keep roughly a pixel of shadow where a straight scale would round it away.
  if (g.shadowOpacity > 0 && size >= 32) paint(shadowOf(bodyMask, size, Math.max(1.1, g.shadowSigma * size), Math.max(1, g.shadowY * size)), () => [0, 0, 0], g.shadowOpacity);
  const top = body.y, h = body.h;
  paint(bodyMask, (y) => {
    const t = Math.max(0, Math.min(1, (y + 0.5 - top) / h));
    return [0, 1, 2].map((k) => BODY_TOP[k] + (BODY_BOTTOM[k] - BODY_TOP[k]) * t) as unknown as [number, number, number];
  });
  BARS.forEach((b, i) => {
    const rect = barRects(size, body)[i];
    paint(coverage(size, stadium(rect)), () => b.color);
  });
  const out = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const a = A[i];
    out[i * 4 + 3] = Math.round(a * 255);
    if (a > 0) {
      out[i * 4] = Math.round(Math.min(1, R[i] / a) * 255);
      out[i * 4 + 1] = Math.round(Math.min(1, G[i] / a) * 255);
      out[i * 4 + 2] = Math.round(Math.min(1, B[i] / a) * 255);
    }
  }
  return out;
}

// ---------- PNG / ICO ----------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** An 8-bit RGBA PNG. */
export function encodePng(rgba: Uint8Array, size: number): Uint8Array {
  const raw = new Uint8Array(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) { raw[y * (size * 4 + 1)] = 0; raw.set(rgba.subarray(y * size * 4, (y + 1) * size * 4), y * (size * 4 + 1) + 1); }
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const v = new DataView(out.buffer);
    v.setUint32(0, data.length);
    out.set(new TextEncoder().encode(type), 4);
    out.set(data, 8);
    v.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const hv = new DataView(ihdr.buffer);
  hv.setUint32(0, size); hv.setUint32(4, size); ihdr[8] = 8; ihdr[9] = 6; // 8-bit, RGBA
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", new Uint8Array(deflateSync(raw, { level: 9 }))), chunk("IEND", new Uint8Array(0))];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const png = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { png.set(p, o); o += p.length; }
  return png;
}

/** An .ico that holds PNG images (Vista and later read them): 6-byte header, 16 bytes per entry, then the PNGs. */
export function renderIco(images: { size: number; png: Uint8Array }[]): Uint8Array {
  const header = 6 + 16 * images.length;
  const total = images.reduce((n, i) => n + i.png.byteLength, header);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint16(0, 0, true); view.setUint16(2, 1, true); view.setUint16(4, images.length, true);
  let offset = header;
  images.forEach((img, i) => {
    const e = 6 + 16 * i;
    out[e] = img.size >= 256 ? 0 : img.size; out[e + 1] = img.size >= 256 ? 0 : img.size; // 0 means 256
    out[e + 2] = 0; out[e + 3] = 0;
    view.setUint16(e + 4, 1, true); view.setUint16(e + 6, 32, true);
    view.setUint32(e + 8, img.png.byteLength, true); view.setUint32(e + 12, offset, true);
    out.set(img.png, offset);
    offset += img.png.byteLength;
  });
  return out;
}

// ---------- outputs ----------

function run(cmd: string[]): void {
  const p = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`${cmd[0]} failed: ${p.stderr.toString().trim() || p.stdout.toString().trim()}`);
}

/** Write every rep into `dir` as an .iconset (icon_16x16.png … icon_512x512@2x.png). */
export function writeIconset(dir: string): string[] {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const cache = new Map<number, Uint8Array>();
  const png = (px: number) => { let p = cache.get(px); if (!p) { p = encodePng(renderIcon(px, "macos"), px); cache.set(px, p); } return p; };
  const files: string[] = [];
  for (const s of ICNS_SIZES) {
    for (const [name, px] of [[`icon_${s}x${s}.png`, s], [`icon_${s}x${s}@2x.png`, s * 2]] as const) {
      writeFileSync(join(dir, name), png(px));
      files.push(name);
    }
  }
  return files;
}

/** Build the .icns; returns false off macOS (iconutil is a macOS tool; the committed file stays). */
export function buildIcon(o: { force?: boolean; out?: string } = {}): boolean {
  const out = o.out ?? ICON_OUT;
  if (!o.force && existsSync(out)) return true;
  if (process.platform !== "darwin") return false;
  const set = join(ROOT, "dist", "Metermark.iconset");
  writeIconset(set);
  mkdirSync(join(out, ".."), { recursive: true });
  run(["iconutil", "-c", "icns", set, "-o", out]);
  rmSync(set, { recursive: true, force: true });
  return true;
}

/** Build the .ico. Pure TypeScript, so it works on every platform. */
export function buildIco(o: { force?: boolean; out?: string } = {}): boolean {
  const out = o.out ?? ICO_OUT;
  if (!o.force && existsSync(out)) return true;
  const images = ICO_SIZES.map((size) => ({ size, png: encodePng(renderIcon(size, "windows"), size) }));
  mkdirSync(join(out, ".."), { recursive: true });
  writeFileSync(out, renderIco(images));
  return true;
}

if (import.meta.main) {
  const force = process.argv.includes("--force");
  const preview = process.argv.indexOf("--preview");
  if (preview >= 0) {
    const dir = process.argv[preview + 1] ?? join(ROOT, "dist", "icon-preview");
    const files = writeIconset(dir);
    for (const s of ICO_SIZES) writeFileSync(join(dir, `windows_${s}.png`), encodePng(renderIcon(s, "windows"), s));
    console.log(`icon: ${files.length} macOS reps and ${ICO_SIZES.length} Windows reps in ${dir}`);
    process.exit(0);
  }
  const ok = buildIcon({ force });
  if (!ok) console.error("icon: iconutil is a macOS tool; keeping the committed src/assets/Metermark.icns");
  else console.log(`icon: ${ICON_OUT} (${(statSync(ICON_OUT).size / 1024).toFixed(0)} KB)`);
  if (buildIco({ force })) console.log(`icon: ${ICO_OUT} (${(statSync(ICO_OUT).size / 1024).toFixed(0)} KB)`);
  if (!ok) process.exit(1);
}
