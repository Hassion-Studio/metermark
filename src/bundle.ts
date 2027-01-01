/**
 * The macOS app bundle: ~/Applications/Metermark.app. Nothing about the agent needs a bundle to run,
 * but System Settings → Login Items names a background item after the bundle its LaunchAgent is
 * associated with — without one, the schedule shows up as "metermark" with a generic icon. So
 * `metermark setup` (and `metermark schedule`) put the real binary inside a minimal bundle with the
 * mark, point the LaunchAgent at it, and register it with Launch Services. `~/.metermark/bin/metermark`
 * becomes a symlink to the bundle's binary so PATH, the docs and self-update keep working.
 *
 * Two ways the bundle gets here. The release ships `Metermark-<version>.app.zip` (manifest key
 * `darwin-app`, built and signed with the Developer ID by scripts/pkg.ts): `installSignedBundle`
 * unzips it, checks the signature and swaps it into place untouched — a bundle's signature lives in
 * its executable and its sealed resources, so nothing here may rewrite or re-sign it. When no signed
 * archive exists for the running version (or it fails to verify), `installBundle` assembles a bundle
 * around the running binary and ad-hoc signs it (`codesign -s -`): Login Items reads the name and
 * icon, but says "from an unidentified developer". Everything here is a no-op off macOS.
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import icnsPath from "./assets/Metermark.icns" with { type: "file" };
import { managedBinDir } from "./config.ts";
import { VERSION } from "./version.ts";

export const BUNDLE_ID = "ai.metermark.agent";
export const BUNDLE_NAME = "Metermark";
/** Login Items falls back to the executable's file name for an unsigned agent, so the executable carries the product name. */
export const BUNDLE_EXECUTABLE = "Metermark";
const LSREGISTER = "/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister";

export function bundleDir(home = homedir()): string {
  return join(home, "Applications", `${BUNDLE_NAME}.app`);
}
export function bundleBinary(dir = bundleDir()): string {
  return join(dir, "Contents", "MacOS", BUNDLE_EXECUTABLE);
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Contents/Info.plist — a background-only (LSUIElement) app so it never shows in the Dock. */
export function renderInfoPlist(version: string): string {
  const v = /^\d+(\.\d+)*$/.test(version) ? version : "0";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>${BUNDLE_NAME}</string>
  <key>CFBundleExecutable</key>
  <string>${BUNDLE_EXECUTABLE}</string>
  <key>CFBundleIconFile</key>
  <string>${BUNDLE_NAME}</string>
  <key>CFBundleIdentifier</key>
  <string>${BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${BUNDLE_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${xml(v)}</string>
  <key>CFBundleVersion</key>
  <string>${xml(v)}</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHumanReadableCopyright</key>
  <string>Metermark</string>
</dict>
</plist>
`;
}

export interface Run { ok: boolean; out: string }
/** Run a command, merging stdout and stderr (codesign reports on stderr). Injectable for tests. */
export type Sh = (cmd: string[]) => Run;
export const sh: Sh = (cmd) => {
  try {
    const r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
    return { ok: r.exitCode === 0, out: `${r.stdout.toString()}${r.stderr.toString()}`.trim() };
  } catch (e) { return { ok: false, out: (e as Error).message }; }
};

/** Ad-hoc (or Developer ID) signature over the whole bundle. Returns the codesign error text, or null. */
export function signBundle(dir: string, identity = process.env.METERMARK_CODESIGN_IDENTITY || "-", run: Sh = sh): string | null {
  const r = run(["codesign", "--force", "--deep", "--sign", identity, "--identifier", BUNDLE_ID, dir]);
  return r.ok ? null : r.out || "codesign failed";
}

// ---------- signatures ----------

export interface BundleSignature {
  /** `developer-id`: a "Developer ID Application" chain; `other`: some other certificate; `adhoc`: `codesign -s -`; `none`: unsigned or no bundle. */
  kind: "developer-id" | "other" | "adhoc" | "none";
  /** The leaf authority as codesign prints it, e.g. "Developer ID Application: Example Studio, Inc. (ABCDE12345)". */
  authority: string | null;
  /** The organization in that authority, e.g. "Example Studio, Inc." — what Login Items shows. */
  signer: string | null;
}

const UNSIGNED: BundleSignature = { kind: "none", authority: null, signer: null };

/** Parse `codesign -dv --verbose=2` output. */
export function parseCodesignInfo(out: string): BundleSignature {
  if (/^Signature=adhoc$/m.test(out)) return { kind: "adhoc", authority: null, signer: null };
  const m = /^Authority=(.+)$/m.exec(out); // the first Authority line is the leaf
  if (!m) return UNSIGNED;
  const authority = m[1].trim();
  const dev = /^Developer ID Application: (.+?)(?: \([A-Z0-9]{10}\))?$/.exec(authority);
  return dev ? { kind: "developer-id", authority, signer: dev[1] } : { kind: "other", authority, signer: authority };
}

/** What signs the bundle at `dir` right now (a local `codesign -dv`, no network). */
export function bundleSignature(dir = bundleDir(), run: Sh = sh): BundleSignature {
  if (!existsSync(bundleBinary(dir))) return UNSIGNED;
  const r = run(["codesign", "-dv", "--verbose=2", dir]);
  return parseCodesignInfo(r.out);
}

/** "signed by Example Studio, Inc." / "ad-hoc signed" / "unsigned", for status lines. */
export function describeSignature(sig: BundleSignature): string {
  switch (sig.kind) {
    case "developer-id": return `signed by ${sig.signer}`;
    case "other": return `signed (${sig.authority})`;
    case "adhoc": return "ad-hoc signed";
    default: return "unsigned";
  }
}

/** A bundle we may install without touching: a Developer ID signature that verifies deep and strict. */
export function verifySignedBundle(dir: string, run: Sh = sh): { ok: true; signature: BundleSignature } | { ok: false; error: string } {
  const signature = bundleSignature(dir, run);
  if (signature.kind !== "developer-id") return { ok: false, error: signature.kind === "none" ? "the bundle is not signed" : `the bundle is ${describeSignature(signature)}, not Developer ID` };
  const v = run(["codesign", "--verify", "--deep", "--strict", dir]);
  if (!v.ok) return { ok: false, error: `signature does not verify: ${(v.out || "codesign --verify failed").split("\n")[0].slice(0, 160)}` };
  return { ok: true, signature };
}

export function registerBundle(dir: string, run: Sh = sh): boolean {
  return existsSync(LSREGISTER) ? run([LSREGISTER, "-f", dir]).ok : false;
}
function unregisterBundle(dir: string): void {
  if (existsSync(LSREGISTER)) sh([LSREGISTER, "-u", dir]);
}

export interface BundleOptions {
  /** The compiled binary to place in the bundle (process.execPath, resolved). */
  binary: string;
  version?: string;
  dir?: string;
  /** Where the PATH symlink goes; null skips the symlink. */
  binDir?: string | null;
  /** Skip codesign + lsregister (tests). */
  register?: boolean;
  icon?: string;
  sh?: Sh;
}

export interface BundleResult {
  dir: string;
  binary: string;
  /** The symlink on PATH, when written. */
  link: string | null;
  signed: boolean;
  signature: BundleSignature;
  registered: boolean;
  warnings: string[];
}

/** True when `a` and `b` are the same file (following the PATH symlink). */
export function sameFile(a: string, b: string): boolean {
  try { return realpathSync(a) === realpathSync(b); } catch { return false; }
}

/** Point `<binDir>/metermark` at the bundle's binary (replacing the installer's copy or a stale link). */
function linkBinary(binDir: string, target: string): string {
  const link = join(binDir, "metermark");
  mkdirSync(binDir, { recursive: true });
  const current = (() => { try { return lstatSync(link); } catch { return null; } })();
  const alreadyLinked = current?.isSymbolicLink() && (() => { try { return readlinkSync(link) === target; } catch { return false; } })();
  if (!alreadyLinked) {
    if (current) unlinkSync(link); // the installer's copy, or a stale link — its bytes now live in the bundle
    symlinkSync(target, link);
  }
  return link;
}

/**
 * Write (or refresh) the bundle around `binary`, then point `<binDir>/metermark` at it. Idempotent:
 * re-running with the binary already inside the bundle rewrites only the plist and the icon.
 */
export function installBundle(o: BundleOptions): BundleResult {
  const dir = o.dir ?? bundleDir();
  const target = bundleBinary(dir);
  const version = o.version ?? VERSION;
  const warnings: string[] = [];
  const run = o.sh ?? sh;
  // A Developer ID bundle that already holds this binary is left exactly as shipped: rewriting its
  // plist or icon, or re-signing it, would break the seal. Only the PATH link and the registration are refreshed.
  if (o.register !== false && process.platform === "darwin" && sameFile(o.binary, target)) {
    const v = verifySignedBundle(dir, run);
    if (v.ok) {
      const link = o.binDir === null ? null : linkBinary(o.binDir ?? managedBinDir(), target);
      const registered = registerBundle(dir, run);
      if (!registered) warnings.push("Launch Services did not register the bundle; Login Items may keep the generic name until next login");
      return { dir, binary: target, link, signed: true, signature: v.signature, registered, warnings };
    }
  }
  mkdirSync(join(dir, "Contents", "MacOS"), { recursive: true });
  mkdirSync(join(dir, "Contents", "Resources"), { recursive: true });
  writeFileSync(join(dir, "Contents", "Info.plist"), renderInfoPlist(version));
  try {
    const iconFile = o.icon ?? icnsPath;
    writeFileSync(join(dir, "Contents", "Resources", `${BUNDLE_NAME}.icns`), readFileSync(iconFile));
  } catch (e) { warnings.push(`icon not written: ${(e as Error).message.slice(0, 120)}`); }
  if (!sameFile(o.binary, target)) {
    // copy beside, rename over: a running `run` under launchd keeps its old inode until it exits
    const tmp = `${target}.new`;
    copyFileSync(o.binary, tmp);
    renameSync(tmp, target);
  }
  // On a case-insensitive volume a rename over "metermark" can keep the old spelling; Login Items shows
  // the file name, so make sure the entry on disk is "Metermark".
  const macos = join(dir, "Contents", "MacOS");
  const entry = readdirSync(macos).find((e) => e.toLowerCase() === BUNDLE_EXECUTABLE.toLowerCase());
  if (entry && entry !== BUNDLE_EXECUTABLE) {
    renameSync(join(macos, entry), `${target}.case`);
    renameSync(`${target}.case`, target);
  }
  const link = o.binDir === null ? null : linkBinary(o.binDir ?? managedBinDir(), target);
  let signed = false, registered = false;
  let signature: BundleSignature = UNSIGNED;
  if (o.register !== false && process.platform === "darwin") {
    const err = signBundle(dir, undefined, run);
    if (err) warnings.push(`not signed: ${err.slice(0, 160)}`); else { signed = true; signature = bundleSignature(dir, run); }
    registered = registerBundle(dir, run);
    if (!registered) warnings.push("Launch Services did not register the bundle; Login Items may keep the generic name until next login");
  }
  return { dir, binary: target, link, signed, signature, registered, warnings };
}

// ---------- the signed bundle from the release ----------

export interface SignedBundleOptions {
  /** `Metermark-<version>.app.zip` as downloaded (already checksum-verified). */
  zip: string;
  dir?: string;
  /** Where the PATH symlink goes; null skips the symlink. */
  binDir?: string | null;
  /** Skip lsregister (tests). The signature check always runs. */
  register?: boolean;
  sh?: Sh;
  /** Extract `zip` into `into` (default `ditto -x -k`). */
  unzip?: (zip: string, into: string) => void;
}

/**
 * Put the release's signed bundle at `dir`: unzip beside it, verify the Developer ID signature deep
 * and strict, then swap directories — the old bundle is renamed aside and removed only once the new
 * one is in place, so a failure leaves the old install untouched. A running `run` keeps its old
 * inode until it exits. Throws when the archive does not hold a bundle that verifies.
 */
export function installSignedBundle(o: SignedBundleOptions): BundleResult {
  const dir = o.dir ?? bundleDir();
  const run = o.sh ?? sh;
  const unzip = o.unzip ?? ((zip: string, into: string) => { const r = run(["ditto", "-x", "-k", zip, into]); if (!r.ok) throw new Error(`could not unpack the bundle: ${r.out.slice(0, 160)}`); });
  const stage = `${dir}.staging-${process.pid}`;
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  const warnings: string[] = [];
  try {
    unzip(o.zip, stage);
    const entries = readdirSync(stage);
    const appName = entries.find((e) => e === `${BUNDLE_NAME}.app`) ?? entries.find((e) => e.endsWith(".app"));
    if (!appName) throw new Error("the archive holds no .app bundle");
    const app = join(stage, appName);
    if (!existsSync(bundleBinary(app))) throw new Error(`the bundle has no Contents/MacOS/${BUNDLE_EXECUTABLE}`);
    const v = verifySignedBundle(app, run);
    if (!v.ok) throw new Error(`downloaded bundle rejected: ${v.error}`);
    const old = `${dir}.old`;
    rmSync(old, { recursive: true, force: true });
    mkdirSync(join(dir, ".."), { recursive: true });
    if (existsSync(dir)) renameSync(dir, old);
    try { renameSync(app, dir); }
    catch (e) { if (!existsSync(dir) && existsSync(old)) renameSync(old, dir); throw e; }
    rmSync(old, { recursive: true, force: true });
    const target = bundleBinary(dir);
    const link = o.binDir === null ? null : linkBinary(o.binDir ?? managedBinDir(), target);
    let registered = false;
    if (o.register !== false && process.platform === "darwin") {
      registered = registerBundle(dir, run);
      if (!registered) warnings.push("Launch Services did not register the bundle; Login Items may keep the generic name until next login");
    }
    return { dir, binary: target, link, signed: true, signature: v.signature, registered, warnings };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** Unregister and delete the bundle. Returns what was removed. */
export function removeBundle(dir = bundleDir(), o: { register?: boolean } = {}): string[] {
  if (!existsSync(dir)) return [];
  if (o.register !== false && process.platform === "darwin") unregisterBundle(dir);
  rmSync(dir, { recursive: true, force: true });
  return [dir];
}

/** The bundle's binary when the bundle is installed on this Mac, else null. */
export function installedBundleBinary(dir = bundleDir(), os: NodeJS.Platform = process.platform): string | null {
  return os === "darwin" && existsSync(bundleBinary(dir)) ? bundleBinary(dir) : null;
}

/** Where a self-update must write: the real file behind the PATH symlink, so the link stays valid. */
export function resolveBinary(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}
