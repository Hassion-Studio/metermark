import { describe, expect, test } from "bun:test";
import { tccProtected } from "./attribution.ts";

describe("tcc-protected working directories", () => {
  const home = "/Users/dev";
  test("Documents, Desktop, Downloads, iCloud and volumes are skipped on macOS", () => {
    for (const p of ["/Users/dev/Documents/app", "/Users/dev/Desktop", "/Users/dev/Downloads/x/y", "/Users/dev/Library/Mobile Documents/com~apple~CloudDocs/p", "/Volumes/USB/repo"]) {
      expect(tccProtected(p, "darwin", home)).toBe(true);
    }
  });
  test("ordinary folders and other platforms are not", () => {
    expect(tccProtected("/Users/dev/dev/metermark", "darwin", home)).toBe(false);
    expect(tccProtected("/Users/dev/Documentsx/app", "darwin", home)).toBe(false);
    expect(tccProtected("/home/dev/Documents/app", "linux", "/home/dev")).toBe(false);
  });
});
