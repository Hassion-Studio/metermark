import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUNDLE_ID, bundleBinary, describeSignature, installBundle, installSignedBundle, parseCodesignInfo, removeBundle, renderInfoPlist, resolveBinary, type Sh } from "./bundle.ts";
import { renderLaunchdPlist } from "./schedule.ts";

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "metermark-bundle-")); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("app bundle", () => {
  test("Info.plist names the app Metermark, hides it from the Dock, and carries the baked version", () => {
    const p = renderInfoPlist("0.1.1");
    expect(p).toContain("<key>CFBundleIdentifier</key>\n  <string>ai.metermark.agent</string>");
    expect(p).toContain("<key>CFBundleName</key>\n  <string>Metermark</string>");
    expect(p).toContain("<key>CFBundleDisplayName</key>\n  <string>Metermark</string>");
    expect(p).toContain("<key>CFBundleExecutable</key>\n  <string>Metermark</string>");
    expect(p).toContain("<key>CFBundleIconFile</key>\n  <string>Metermark</string>");
    expect(p).toContain("<key>CFBundleShortVersionString</key>\n  <string>0.1.1</string>");
    expect(p).toContain("<key>CFBundleVersion</key>\n  <string>0.1.1</string>");
    expect(p).toContain("<key>LSUIElement</key>\n  <true/>");
    expect(p).toContain("<key>LSMinimumSystemVersion</key>\n  <string>12.0</string>");
    expect(renderInfoPlist("dev")).toContain("<key>CFBundleVersion</key>\n  <string>0</string>");
  });

  test("the LaunchAgent names the bundle so Login Items shows Metermark with the mark", () => {
    const spec = { command: ["/Users/me/Applications/Metermark.app/Contents/MacOS/Metermark", "run"], intervalMinutes: 15, stdoutPath: "/tmp/launchd.log" };
    const p = renderLaunchdPlist({ ...spec, bundleId: BUNDLE_ID });
    expect(p).toContain("<key>AssociatedBundleIdentifiers</key>\n  <array>\n    <string>ai.metermark.agent</string>\n  </array>");
    expect(p).toContain("<string>/Users/me/Applications/Metermark.app/Contents/MacOS/Metermark</string>\n    <string>run</string>");
    expect(renderLaunchdPlist(spec)).not.toContain("AssociatedBundleIdentifiers");
  });

  test("installBundle lays out the bundle, embeds the icon, moves the binary in, and links ~/.metermark/bin; re-runs are idempotent", () => {
    const home = join(dir, "home");
    const binDir = join(home, ".metermark", "bin");
    const installed = join(binDir, "metermark");
    const app = join(home, "Applications", "Metermark.app");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(installed, "#!/bin/sh\necho 0.1.1\n"); chmodSync(installed, 0o755);

    const r = installBundle({ binary: installed, version: "0.1.1", dir: app, binDir, register: false });
    expect(r.dir).toBe(app);
    expect(r.binary).toBe(bundleBinary(app));
    expect(r.binary.endsWith("/Contents/MacOS/Metermark")).toBe(true);
    expect(r.warnings).toEqual([]);
    expect(readFileSync(join(app, "Contents", "Info.plist"), "utf8")).toContain("<string>0.1.1</string>");
    expect(statSync(join(app, "Contents", "Resources", "Metermark.icns")).size).toBeGreaterThan(10_000);
    expect(readFileSync(r.binary, "utf8")).toContain("echo 0.1.1");
    expect(statSync(r.binary).mode & 0o111).toBeTruthy();
    expect(lstatSync(installed).isSymbolicLink()).toBe(true);
    expect(readlinkSync(installed)).toBe(r.binary);
    expect(resolveBinary(installed)).toBe(realpathSync(r.binary));
    expect(existsSync(`${r.binary}.new`)).toBe(false);

    // Running again through the symlink: the binary is already the bundle's, nothing is copied over itself.
    const again = installBundle({ binary: installed, version: "0.1.2", dir: app, binDir, register: false });
    expect(again.binary).toBe(r.binary);
    expect(readlinkSync(installed)).toBe(r.binary);
    expect(readFileSync(join(app, "Contents", "Info.plist"), "utf8")).toContain("<string>0.1.2</string>");
    expect(readFileSync(r.binary, "utf8")).toContain("echo 0.1.1");

    expect(removeBundle(app, { register: false })).toEqual([app]);
    expect(existsSync(app)).toBe(false);
    expect(removeBundle(app, { register: false })).toEqual([]);
  });

  // The rename-over-the-old-spelling case only exists on case-insensitive volumes; on Linux CI the two names are different files.
  test.skipIf(process.platform !== "darwin")("an executable left as lowercase 'metermark' (case-insensitive volume) is renamed to Metermark, never deleted", () => {
    const home = join(dir, "home2");
    const binDir = join(home, ".metermark", "bin");
    const app = join(home, "Applications", "Metermark.app");
    const macos = join(app, "Contents", "MacOS");
    mkdirSync(binDir, { recursive: true }); mkdirSync(macos, { recursive: true });
    writeFileSync(join(macos, "metermark"), "#!/bin/sh\necho old layout\n"); chmodSync(join(macos, "metermark"), 0o755);
    const fresh = join(binDir, "metermark");
    writeFileSync(fresh, "#!/bin/sh\necho 0.1.1\n"); chmodSync(fresh, 0o755);
    const r = installBundle({ binary: fresh, version: "0.1.1", dir: app, binDir, register: false });
    const entries = readdirSync(macos);
    expect(entries).toContain("Metermark");
    expect(entries.filter((e) => e.toLowerCase() === "metermark").length).toBe(1);
    expect(readFileSync(r.binary, "utf8")).toContain("echo 0.1.1");
    expect(readlinkSync(fresh)).toBe(r.binary);
  });
});

// ---------- the signed bundle from the release ----------

const DEV_ID = `Executable=/Users/me/Applications/Metermark.app/Contents/MacOS/Metermark
Identifier=ai.metermark.agent
Format=app bundle with Mach-O universal (x86_64 arm64)
CodeDirectory v=20500 size=1234 flags=0x10000(runtime) hashes=30+7 location=embedded
Signature size=9012
Authority=Developer ID Application: Example Studio, Inc. (ABCDE12345)
Authority=Developer ID Certification Authority
Authority=Apple Root CA
Timestamp=Sep 12, 2026 at 1:00:00 AM
Info.plist entries=13
Sealed Resources version=2 rules=13 files=2`;
const ADHOC = `Executable=/Users/me/Applications/Metermark.app/Contents/MacOS/Metermark
Identifier=ai.metermark.agent
CodeDirectory v=20400 size=480267 flags=0x2(adhoc) hashes=15002+3 location=embedded
Signature=adhoc
Info.plist entries=13`;

/** A fake codesign: `-dv` answers per path, `--verify` passes, and every call is recorded. */
function fakeSh(info: (path: string) => string, calls: string[][] = []): Sh {
  return (cmd) => {
    calls.push(cmd);
    if (cmd[0] === "codesign" && cmd[1] === "-dv") return { ok: true, out: info(cmd[cmd.length - 1]) };
    return { ok: true, out: "" };
  };
}
/** The "zip" is a directory holding Metermark.app; unzipping copies it into the stage. */
const copyUnzip = (zip: string, into: string) => cpSync(zip, into, { recursive: true });

function fixtureApp(root: string, body: string): string {
  const app = join(root, "Metermark.app");
  mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
  writeFileSync(join(app, "Contents", "Info.plist"), renderInfoPlist("0.1.5"));
  writeFileSync(bundleBinary(app), body); chmodSync(bundleBinary(app), 0o755);
  return root;
}

describe("signed bundle", () => {
  test("codesign output parses to Developer ID, ad-hoc, or unsigned", () => {
    expect(parseCodesignInfo(DEV_ID)).toEqual({ kind: "developer-id", authority: "Developer ID Application: Example Studio, Inc. (ABCDE12345)", signer: "Example Studio, Inc." });
    expect(parseCodesignInfo(ADHOC)).toEqual({ kind: "adhoc", authority: null, signer: null });
    expect(parseCodesignInfo("/x: code object is not signed at all")).toEqual({ kind: "none", authority: null, signer: null });
    expect(parseCodesignInfo("Authority=Apple Development: Someone (ABCDEFGHIJ)").kind).toBe("other");
    expect(describeSignature(parseCodesignInfo(DEV_ID))).toBe("signed by Example Studio, Inc.");
    expect(describeSignature(parseCodesignInfo(ADHOC))).toBe("ad-hoc signed");
    expect(describeSignature(parseCodesignInfo(""))).toBe("unsigned");
  });

  test("installSignedBundle swaps a verified bundle in, relinks ~/.metermark/bin, never re-signs, and leaves nothing behind", () => {
    const home = join(dir, "signed");
    const binDir = join(home, ".metermark", "bin");
    const app = join(home, "Applications", "Metermark.app");
    mkdirSync(binDir, { recursive: true });
    fixtureApp(join(home, "Applications"), "#!/bin/sh\necho old adhoc\n"); // the ad-hoc bundle a 0.1.4 install has
    writeFileSync(join(binDir, "metermark"), "#!/bin/sh\necho installer copy\n"); chmodSync(join(binDir, "metermark"), 0o755);
    const zip = fixtureApp(join(dir, "release-0.1.5"), "#!/bin/sh\necho 0.1.5 signed\n");
    const calls: string[][] = [];
    const sh = fakeSh((p) => p.includes(".staging-") ? DEV_ID : ADHOC, calls);

    const r = installSignedBundle({ zip, dir: app, binDir, register: false, sh, unzip: copyUnzip });
    expect(r.signed).toBe(true);
    expect(r.signature).toEqual({ kind: "developer-id", authority: "Developer ID Application: Example Studio, Inc. (ABCDE12345)", signer: "Example Studio, Inc." });
    expect(r.binary).toBe(bundleBinary(app));
    expect(readFileSync(r.binary, "utf8")).toContain("0.1.5 signed");
    expect(readlinkSync(join(binDir, "metermark"))).toBe(r.binary);
    expect(existsSync(`${app}.old`)).toBe(false);
    expect(readdirSync(join(home, "Applications")).filter((e) => e.includes("staging"))).toEqual([]);
    expect(calls.some((c) => c[0] === "codesign" && c.includes("--sign"))).toBe(false);
    expect(calls.some((c) => c[0] === "codesign" && c[1] === "--verify" && c.includes("--strict"))).toBe(true);
  });

  test("an archive whose bundle is ad-hoc signed or fails to verify is rejected and the installed bundle stays", () => {
    const home = join(dir, "rejected");
    const app = join(home, "Applications", "Metermark.app");
    fixtureApp(join(home, "Applications"), "#!/bin/sh\necho keep me\n");
    const zip = fixtureApp(join(dir, "release-bad"), "#!/bin/sh\necho impostor\n");
    expect(() => installSignedBundle({ zip, dir: app, binDir: null, register: false, sh: fakeSh(() => ADHOC), unzip: copyUnzip })).toThrow("ad-hoc signed, not Developer ID");
    const failing: Sh = (cmd) => cmd[1] === "-dv" ? { ok: true, out: DEV_ID } : cmd[1] === "--verify" ? { ok: false, out: "invalid resource directory (directory or file modified)" } : { ok: true, out: "" };
    expect(() => installSignedBundle({ zip, dir: app, binDir: null, register: false, sh: failing, unzip: copyUnzip })).toThrow("does not verify");
    expect(readFileSync(bundleBinary(app), "utf8")).toContain("keep me");
    expect(existsSync(`${app}.old`)).toBe(false);
    expect(readdirSync(join(home, "Applications")).filter((e) => e.includes("staging"))).toEqual([]);
  });
});
