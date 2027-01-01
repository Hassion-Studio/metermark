/**
 * The app icon (scripts/icon.ts): drawn on Apple's grid, with continuous corners, at every size
 * macOS and Windows ask for. Pixel checks run at 256 px so the suite stays fast.
 */
import { describe, expect, test } from "bun:test";
import { barRects, bodyRect, CORNER_EXTENT, cornerInset, encodePng, ICNS_SIZES, ICO_SIZES, renderIco, renderIcon } from "../scripts/icon.ts";

const alphaAt = (rgba: Uint8Array, size: number, x: number, y: number) => rgba[(y * size + x) * 4 + 3];
const rgbAt = (rgba: Uint8Array, size: number, x: number, y: number) => [0, 1, 2].map((k) => rgba[(y * size + x) * 4 + k]);

describe("geometry", () => {
  test("the macOS body sits on Apple's grid; small reps use Apple's 1/16 margin; Windows is edge to edge", () => {
    expect(bodyRect(1024, "macos")).toEqual({ x: 100, y: 100, w: 824, h: 824 });
    expect(bodyRect(256, "macos")).toEqual({ x: 25, y: 25, w: 206, h: 206 });
    expect(bodyRect(128, "macos")).toEqual({ x: 12, y: 12, w: 104, h: 104 });
    expect(bodyRect(32, "macos")).toEqual({ x: 2, y: 2, w: 28, h: 28 });
    expect(bodyRect(16, "macos")).toEqual({ x: 1, y: 1, w: 14, h: 14 });
    expect(bodyRect(256, "windows")).toEqual({ x: 0, y: 0, w: 256, h: 256 });
  });

  test("the continuous corner starts 1.53 r from the corner and reaches the side monotonically", () => {
    expect(cornerInset(0)).toBeCloseTo(CORNER_EXTENT, 6);
    expect(cornerInset(CORNER_EXTENT)).toBe(0);
    let prev = Infinity;
    for (let d = 0; d <= CORNER_EXTENT; d += 0.01) { const v = cornerInset(d); expect(v).toBeLessThanOrEqual(prev + 1e-9); prev = v; }
    // symmetric about the diagonal: the inset at depth d is the depth at inset d
    expect(cornerInset(cornerInset(0.3))).toBeCloseTo(0.3, 2);
  });

  test("bars are centred in the body, and on whole pixels at 64 px and below", () => {
    for (const size of [1024, 256]) {
      const body = bodyRect(size, "macos");
      const bars = barRects(size, body);
      const left = bars[0].x - body.x, right = body.x + body.w - (bars[3].x + bars[3].w);
      expect(Math.abs(left - right)).toBeLessThan(0.01);
    }
    for (const size of [16, 32, 64]) {
      for (const b of barRects(size, bodyRect(size, "macos"))) for (const v of [b.x, b.y, b.w, b.h]) expect(Number.isInteger(v)).toBe(true);
    }
  });
});

describe("pixels", () => {
  const S = 256;
  const img = renderIcon(S, "macos");

  test("transparent outside the body and at the corners, opaque inside; a soft shadow only below", () => {
    expect(alphaAt(img, S, 5, 5)).toBe(0);
    expect(alphaAt(img, S, 26, 26)).toBe(0); // inside the body's box, outside the continuous corner
    expect(alphaAt(img, S, 128, 128)).toBe(255);
    expect(alphaAt(img, S, 128, 30)).toBe(255);
    expect(alphaAt(img, S, 128, 233)).toBeGreaterThan(alphaAt(img, S, 128, 22)); // shadow falls below, not above
    expect(alphaAt(img, S, 128, 250)).toBe(0);
  });

  test("the brand colours: a near-black body, white bars, one indigo bar", () => {
    const bars = barRects(S, bodyRect(S, "macos"));
    const centre = (i: number) => [Math.floor(bars[i].x + bars[i].w / 2), Math.floor(bars[i].y + bars[i].h / 2)] as const;
    expect(rgbAt(img, S, ...centre(0))).toEqual([255, 255, 255]);
    expect(rgbAt(img, S, ...centre(2))).toEqual([0x3b, 0x3f, 0xf2]);
    const body = rgbAt(img, S, 40, 200);
    expect(Math.max(...body)).toBeLessThan(0x20);
  });

  test("PNG, .icns and .ico outputs cover every size", () => {
    const png = encodePng(renderIcon(16, "macos"), 16);
    expect([...png.slice(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(new DataView(png.buffer).getUint32(16)).toBe(16); // IHDR width
    expect(ICNS_SIZES.flatMap((s) => [s, s * 2]).sort((a, b) => a - b)).toEqual([16, 32, 32, 64, 128, 256, 256, 512, 512, 1024]);
    const ico = renderIco(ICO_SIZES.map((size) => ({ size, png: encodePng(renderIcon(size, "windows"), size) })));
    const v = new DataView(ico.buffer);
    expect(v.getUint16(4, true)).toBe(ICO_SIZES.length);
    expect(ico[6 + 16 * (ICO_SIZES.length - 1)]).toBe(0); // 256 is written as 0
  });
});
