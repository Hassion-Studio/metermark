#!/usr/bin/env bun
/**
 * bun run release [--dry-run] [--version X.Y.Z] [--icon] [--build <targets>] [--publish] [--repo owner/name]
 *
 * Builds the agent for every supported platform, writes SHA-256 sidecars and the release manifest, and
 * publishes them as the GitHub release v<version>. Every Metermark server points its /install script
 * and /download/… routes at those releases (site/lib/install/manifest.ts).
 *
 *   metermark-<platform>[.exe]     the binary, with a .sha256 beside it ("<hex>  <file>")
 *   Metermark-<version>.app.zip    the macOS app bundle the agent swaps into ~/Applications (scripts/pkg.ts)
 *   Metermark-<version>.pkg        the macOS fleet package (scripts/pkg.ts; built on a Mac)
 *   Metermark-<version>.msi        the Windows fleet package (scripts/msi.ts; needs WiX)
 *   manifest.json                  { version, published_at, assets: { <key>: { url, sha256, size } } }
 *
 * Asset keys: darwin-arm64, darwin-x64, linux-x64, windows-x64, darwin-app, darwin-pkg, windows-msi.
 * `darwin-app` and `darwin-pkg` come out of the same build step (`--build darwin-pkg`, or `darwin-app`).
 *
 * Phases. With no flags the script builds everything this host can and publishes (the local path).
 * CI splits it across runners: `--build darwin-arm64,darwin-x64,darwin-pkg` on macOS, `--build linux-x64`
 * on Linux, `--build windows-x64,windows-msi` on Windows (the icon and version resources can only be
 * stamped there), then `--publish` on one runner once the artifacts are gathered under
 * dist/release/<version>/. Publish reads what is on disk, never rebuilds, and uses the `gh` CLI.
 *
 * Nothing about a server is baked into a binary: the install script tells `metermark setup` which one
 * it came from.
 *
 * Signing is optional. The darwin binaries are ad-hoc signed unless METERMARK_CODESIGN_IDENTITY names a
 * "Developer ID Application: …" identity in this Mac's keychain; METERMARK_NOTARY_PROFILE (a `notarytool
 * store-credentials` profile) also submits them for notarization, and METERMARK_INSTALLER_IDENTITY signs
 * the .pkg. On Windows, METERMARK_WINDOWS_SIGN_CMD (a signtool command line) signs the .exe and the .msi.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildIco, buildIcon, ICO_OUT, ICON_OUT } from "./icon.ts";
import { buildMsi } from "./msi.ts";
import { buildPkg } from "./pkg.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
const DIST = join(ROOT, "dist", "release");
export const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-x64", "windows-x64"] as const;
export const PACKAGES = ["darwin-app", "darwin-pkg", "windows-msi"] as const;
type Platform = (typeof PLATFORMS)[number];
type Target = Platform | (typeof PACKAGES)[number];
const ALL_TARGETS: Target[] = [...PLATFORMS, ...PACKAGES];
const BUNDLE_ID = "ai.metermark.agent";

const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const versionArg = argv[argv.indexOf("--version") + 1];
const version = argv.includes("--version") && versionArg ? versionArg : (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version;
const repo = argv.includes("--repo") ? argv[argv.indexOf("--repo") + 1] : process.env.GITHUB_REPOSITORY || "Hassion-Studio/metermark";
const codesignIdentity = process.env.METERMARK_CODESIGN_IDENTITY || null;
const installerIdentity = process.env.METERMARK_INSTALLER_IDENTITY || null;
const notaryProfile = process.env.METERMARK_NOTARY_PROFILE || null;
const windowsSignCmd = process.env.METERMARK_WINDOWS_SIGN_CMD || null;

/** `--build a,b,c` → the targets to build; `--publish` → publish only; neither → build what this host can, then publish. */
const buildArg = argv.includes("--build") ? argv[argv.indexOf("--build") + 1] : null;
const publishOnly = argv.includes("--publish") && !buildArg;
const buildOnly = !!buildArg && !argv.includes("--publish");
const requested: Target[] = buildArg
  ? buildArg.split(",").map((t) => t.trim()).filter(Boolean).map((t) => {
    if (!(ALL_TARGETS as string[]).includes(t)) throw new Error(`unknown target ${t}; one of ${ALL_TARGETS.join(", ")}`);
    return t as Target;
  })
  : buildableHere();

/** What this host can build: binaries anywhere (Bun cross-compiles), the pkg on macOS, the msi where WiX is. */
function buildableHere(): Target[] {
  const t: Target[] = [...PLATFORMS];
  if (process.platform === "darwin") t.push("darwin-pkg");
  t.push("windows-msi"); // buildMsi degrades to the .wxs when WiX is missing
  return t;
}

/** The file a platform build lands in. */
export function binaryFile(platform: Platform, v = version): string {
  return join(DIST, v, `metermark-${platform}${platform.startsWith("windows") ? ".exe" : ""}`);
}
export const pkgFile = (v = version) => join(DIST, v, `Metermark-${v}.pkg`);
export const appZipFile = (v = version) => join(DIST, v, `Metermark-${v}.app.zip`);
export const msiFile = (v = version) => join(DIST, v, `Metermark-${v}.msi`);

function sha256(path: string): string {
  const h = new Bun.CryptoHasher("sha256");
  h.update(readFileSync(path));
  return h.digest("hex");
}

function run(cmd: string[], cwd = ROOT): string {
  const p = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", cwd });
  if (p.exitCode !== 0) throw new Error(`${cmd.slice(0, 2).join(" ")} failed:\n${p.stderr.toString()}${p.stdout.toString()}`);
  return p.stdout.toString();
}

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;

/** Sign a darwin binary: Developer ID when configured, ad-hoc otherwise. Only possible on a Mac. */
function signDarwin(file: string): string {
  if (process.platform !== "darwin") return "unsigned (not built on macOS)";
  const args = codesignIdentity
    ? ["codesign", "--force", "--sign", codesignIdentity, "--identifier", BUNDLE_ID, "--options", "runtime", "--timestamp", file]
    : ["codesign", "--force", "--sign", "-", "--identifier", BUNDLE_ID, file];
  run(args);
  if (codesignIdentity && notaryProfile) {
    const zip = `${file}.zip`;
    run(["ditto", "-c", "-k", "--keepParent", file, zip]);
    run(["xcrun", "notarytool", "submit", zip, "--keychain-profile", notaryProfile, "--wait"]);
    return `signed as ${codesignIdentity} and notarized`;
  }
  return codesignIdentity ? `signed as ${codesignIdentity}` : "ad-hoc signed";
}

/** Sign a Windows .exe with the configured signtool command line; only meaningful on Windows. */
function signWindows(file: string): string {
  if (!windowsSignCmd) return "unsigned (METERMARK_WINDOWS_SIGN_CMD not set)";
  run([...windowsSignCmd.split(/\s+/).filter(Boolean), file]);
  return "signed";
}

function writeSidecar(file: string, sha: string): void {
  writeFileSync(`${file}.sha256`, `${sha}  ${basename(file)}\n`);
}

async function build(platform: Platform): Promise<void> {
  const out = binaryFile(platform);
  mkdirSync(join(DIST, version), { recursive: true });
  const cmd = [
    "bun", "build", "--compile", `--target=bun-${platform}`, join(ROOT, "src", "cli.ts"), "--outfile", out,
    "--define", `METERMARK_VERSION=${JSON.stringify(version)}`,
  ];
  // The Windows resources (icon, product name, version) can only be stamped when compiling on Windows.
  if (platform === "windows-x64" && process.platform === "win32") {
    const v4 = `${version.split("-")[0].split(".").concat("0", "0", "0").slice(0, 4).join(".")}`;
    cmd.push(`--windows-icon=${ICO_OUT}`, "--windows-title=Metermark", "--windows-publisher=Metermark", `--windows-version=${v4}`,
      "--windows-description=Metermark agent", "--windows-copyright=Metermark");
  }
  run(cmd);
  const signature = platform.startsWith("darwin") ? signDarwin(out) : platform.startsWith("windows") ? signWindows(out) : "not signed (linux)";
  const sha = sha256(out); // after signing: the signature is part of the bytes the installer verifies
  writeSidecar(out, sha);
  console.log(`built ${platform}: ${mb(statSync(out).size)}  sha256 ${sha.slice(0, 12)}…  ${signature}`);
}

async function buildDarwinPkg(): Promise<void> {
  if (process.platform !== "darwin") { console.log("darwin-app/darwin-pkg skipped: the signed bundle and Metermark-<version>.pkg are built only on macOS (codesign, pkgbuild/productbuild)"); return; }
  const binaries = (["darwin-arm64", "darwin-x64"] as const).map((p) => binaryFile(p)).filter(existsSync);
  if (!binaries.length) throw new Error("darwin-pkg needs a darwin build in the same run (or on disk under dist/release/<version>)");
  const pkg = await buildPkg({ version, binaries, out: join(DIST, version), codesignIdentity, installerIdentity, notaryProfile });
  writeSidecar(pkg.app.zip, pkg.app.sha256);
  console.log(`built ${basename(pkg.app.zip)}: ${mb(pkg.app.size)}  sha256 ${pkg.app.sha256.slice(0, 12)}…  the signed bundle (darwin-app)`);
  writeSidecar(pkg.pkg, pkg.sha256);
  console.log(`built ${basename(pkg.pkg)}: ${mb(pkg.size)}  sha256 ${pkg.sha256.slice(0, 12)}…  ${pkg.universal ? "universal" : ""} ${pkg.signature}`);
}

async function buildWindowsMsi(): Promise<void> {
  const binary = binaryFile("windows-x64");
  if (!existsSync(binary)) throw new Error("windows-msi needs the windows-x64 build in the same run (or on disk under dist/release/<version>)");
  try {
    const r = await buildMsi({ version, binary, out: join(DIST, version), icon: ICO_OUT, signCommand: windowsSignCmd });
    if (!r.msi) { console.log(`windows-msi skipped: ${r.note}`); return; }
    writeSidecar(r.msi, r.sha256!);
    console.log(`built ${basename(r.msi)}: ${mb(r.size!)}  sha256 ${r.sha256!.slice(0, 12)}…  ${r.note}`);
  } catch (e) {
    // never fail a release on the package — but say why, in full, so a CI log is enough to fix it
    console.log(`windows-msi skipped: ${(e as Error).message.trim().slice(0, 4000)}`);
  }
}

/** Everything on disk for this version, by manifest key. */
function assetsOnDisk(): { key: Target; file: string }[] {
  const found: { key: Target; file: string }[] = [];
  for (const p of PLATFORMS) if (existsSync(binaryFile(p))) found.push({ key: p, file: binaryFile(p) });
  if (existsSync(appZipFile())) found.push({ key: "darwin-app", file: appZipFile() });
  if (existsSync(pkgFile())) found.push({ key: "darwin-pkg", file: pkgFile() });
  if (existsSync(msiFile())) found.push({ key: "windows-msi", file: msiFile() });
  return found;
}

function publish(): void {
  const found = assetsOnDisk();
  if (!found.length) throw new Error(`nothing to publish under ${join(DIST, version)}`);
  const tag = `v${version}`;
  const assets: Record<string, { url: string; sha256: string; size: number }> = {};
  const files: string[] = [];
  for (const { key, file } of found) {
    const sha = sha256(file); // recomputed: the sidecar is for humans, the manifest is what installers verify
    writeSidecar(file, sha);
    assets[key] = { url: `https://github.com/${repo}/releases/download/${tag}/${basename(file)}`, sha256: sha, size: statSync(file).size };
    files.push(file, `${file}.sha256`);
    console.log(`${dryRun ? "would publish" : "publishing"} ${key} ${basename(file)} (${mb(assets[key].size)})`);
  }
  const manifestPath = join(DIST, version, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify({ version, published_at: new Date().toISOString(), assets }, null, 2) + "\n");
  if (dryRun) { console.log(`manifest written to ${manifestPath}`); return; }
  // One call uploads everything before the release goes public, so "latest" never points at half a release.
  const pre = version.includes("-") ? ["--prerelease"] : [];
  console.log(run(["gh", "release", "create", tag, "--repo", repo, "--title", `Metermark ${version}`, "--generate-notes", ...pre, ...files, manifestPath]).trim());
}

async function main() {
  const phase = publishOnly ? "publish" : buildOnly ? `build ${requested.join(", ")}` : `build ${requested.join(", ")} + publish`;
  console.log(`release ${version} → ${phase}${dryRun ? " (dry run, no upload)" : ""}`);
  if (!publishOnly) {
    if (argv.includes("--icon") || !existsSync(ICON_OUT)) {
      if (!buildIcon({ force: argv.includes("--icon") })) throw new Error(`${ICON_OUT} is missing and can only be built on macOS (sips + iconutil)`);
      console.log(`icon: ${ICON_OUT}`);
    }
    if (argv.includes("--icon") || !existsSync(ICO_OUT)) {
      if (!buildIco({ force: argv.includes("--icon") })) throw new Error(`${ICO_OUT} is missing and can only be built on macOS (sips)`);
      console.log(`icon: ${ICO_OUT}`);
    }
    for (const t of requested) if ((PLATFORMS as readonly string[]).includes(t)) await build(t as Platform);
    if (requested.includes("darwin-pkg") || requested.includes("darwin-app")) await buildDarwinPkg();
    if (requested.includes("windows-msi")) await buildWindowsMsi();
  }
  if (buildOnly) { console.log(`built into ${join(DIST, version)}; run with --publish to create the GitHub release`); return; }
  publish();
}

main().catch((e) => { console.error((e as Error).message); process.exit(1); });
