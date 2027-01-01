#!/usr/bin/env bun
/**
 * bun run scripts/pkg.ts --binary <darwin build> [--binary <other arch>] [--version X.Y.Z] [--out dir]
 *
 * The fleet package (site/content/docs/mdm.md §1): `Metermark-<version>.pkg`, a product archive an
 * IT admin pushes with Jamf, Kandji, Mosyle or Intune. `scripts/release.ts` calls `buildPkg` after the
 * darwin builds; this file also runs on its own. macOS only (`pkgbuild`, `productbuild`, `lipo`).
 *
 * What it installs, all owned by root:
 *   /Applications/Metermark.app                          the agent as a background-only bundle (universal when
 *                                                        both darwin builds are given; the identity Login Items shows)
 *   /Applications/Metermark.app/Contents/Resources/uninstall.sh
 *   /Library/LaunchAgents/ai.metermark.agent.plist       a SYSTEM LaunchAgent: launchd starts `Metermark run` in
 *                                                        every user's session, as that user — no root daemon
 *   /usr/local/bin/metermark                             a symlink to the bundle's binary, so `metermark status` works
 *
 * postinstall registers the bundle with Launch Services, retires a self-install's per-user LaunchAgent,
 * and bootstraps the system agent for whoever is logged in; everyone else gets it at their next login.
 * The bundle is not relocatable (a self-install's ~/Applications/Metermark.app must not capture it).
 *
 * The same signed bundle is also written on its own as `Metermark-<version>.app.zip` (manifest key
 * `darwin-app`): that is what a self-install's `setup`, `schedule` and `update` download and swap into
 * ~/Applications untouched, so the release signature survives on every Mac (src/bundle.ts).
 *
 * Signing is optional and off by default (the package is unsigned; Gatekeeper is not consulted for an
 * MDM-pushed package). METERMARK_CODESIGN_IDENTITY ("Developer ID Application: …") signs the bundle with
 * the hardened runtime; with METERMARK_NOTARY_PROFILE the bundle is notarized and stapled before it is
 * zipped and packaged (untested until a notary profile exists on the release machine);
 * METERMARK_INSTALLER_IDENTITY ("Developer ID Installer: …") signs the package, and with all three the
 * package is notarized and stapled too.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { BUNDLE_EXECUTABLE, BUNDLE_ID, BUNDLE_NAME, renderInfoPlist } from "../src/bundle.ts";
import { LAUNCHD_LABEL, renderLaunchdPlist } from "../src/schedule.ts";
import { ICON_OUT } from "./icon.ts";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

export const PKG_IDENTIFIER = "ai.metermark.agent.pkg";
export const APP_PATH = `/Applications/${BUNDLE_NAME}.app`;
export const APP_BINARY = `${APP_PATH}/Contents/MacOS/${BUNDLE_EXECUTABLE}`;
export const SYSTEM_AGENT_PLIST = `/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`;
export const PATH_LINK = "/usr/local/bin/metermark";
/** The system agent's cadence; the agent reads `sync_interval_minutes` itself and does nothing when it is 0. */
export const PKG_INTERVAL_MINUTES = 15;
export const MIN_OS = "12.0";

export interface PkgOptions {
  version: string;
  /** darwin builds; two architectures are combined with `lipo` into one universal binary. */
  binaries: string[];
  /** Where `Metermark-<version>.pkg` is written. */
  out: string;
  icon?: string;
  codesignIdentity?: string | null;
  installerIdentity?: string | null;
  notaryProfile?: string | null;
  /** Keep the staging directory (default: removed after the build). */
  keepStage?: boolean;
}

export interface PkgResult {
  pkg: string;
  sha256: string;
  size: number;
  /** What was signed, in words. */
  signature: string;
  universal: boolean;
  /** The signed bundle on its own (`darwin-app`), zipped with `ditto --keepParent`. */
  app: { zip: string; sha256: string; size: number };
}

function run(cmd: string[], cwd = ROOT): string {
  const p = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", cwd });
  if (p.exitCode !== 0) throw new Error(`${cmd.slice(0, 2).join(" ")} failed:\n${p.stderr.toString()}${p.stdout.toString()}`);
  return p.stdout.toString();
}

function sha256(path: string): string {
  const h = new Bun.CryptoHasher("sha256");
  h.update(readFileSync(path));
  return h.digest("hex");
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The system LaunchAgent: same renderer as the self-install, pointed at /Applications, no per-user log path. */
export function renderSystemAgentPlist(): string {
  return renderLaunchdPlist({ command: [APP_BINARY, "run"], intervalMinutes: PKG_INTERVAL_MINUTES, bundleId: BUNDLE_ID });
}

/** pkgbuild's component plist: never relocate the bundle onto a self-install's copy, always upgrade in place. */
export function renderComponentPlist(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<array>
  <dict>
    <key>BundleHasStrictIdentifier</key>
    <true/>
    <key>BundleIsRelocatable</key>
    <false/>
    <key>BundleIsVersionChecked</key>
    <false/>
    <key>BundleOverwriteAction</key>
    <string>upgrade</string>
    <key>RootRelativeBundlePath</key>
    <string>Applications/${BUNDLE_NAME}.app</string>
  </dict>
</array>
</plist>
`;
}

/** productbuild's distribution: one required choice, no customization, macOS 12+, both architectures. */
export function renderDistribution(version: string, componentPkg: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="2">
  <title>${BUNDLE_NAME} ${xml(version)}</title>
  <organization>ai.metermark</organization>
  <domains enable_localSystem="true"/>
  <options customize="never" require-scripts="false" hostArchitectures="arm64,x86_64" rootVolumeOnly="true"/>
  <volume-check>
    <allowed-os-versions>
      <os-version min="${MIN_OS}"/>
    </allowed-os-versions>
  </volume-check>
  <choices-outline>
    <line choice="default">
      <line choice="${PKG_IDENTIFIER}"/>
    </line>
  </choices-outline>
  <choice id="default"/>
  <choice id="${PKG_IDENTIFIER}" visible="false">
    <pkg-ref id="${PKG_IDENTIFIER}"/>
  </choice>
  <pkg-ref id="${PKG_IDENTIFIER}" version="${xml(version)}" onConclusion="none">${xml(basename(componentPkg))}</pkg-ref>
</installer-gui-script>
`;
}

/** Shell shared by the install scripts: the users with a GUI session right now, as `uid name`. */
const CONSOLE_USERS = `console_users() {
  who | awk '$2 == "console" { print $1 }' | sort -u | while read -r name; do
    uid=$(id -u "$name" 2>/dev/null) || continue
    [ "$uid" -ge 500 ] || continue
    echo "$uid $name"
  done
}`;

export function renderPreinstall(): string {
  return `#!/bin/bash
# Metermark fleet package — preinstall: stop the running agent so the bundle can be replaced.
set -u
LABEL="${LAUNCHD_LABEL}"
${CONSOLE_USERS}
console_users | while read -r uid name; do
  launchctl bootout "gui/$uid/$LABEL" >/dev/null 2>&1 || true
done
exit 0
`;
}

export function renderPostinstall(): string {
  return `#!/bin/bash
# Metermark fleet package — postinstall: register the bundle and start the agent for whoever is logged in.
# Everyone else gets it at their next login: launchd loads /Library/LaunchAgents for every user session.
set -u
APP="${APP_PATH}"
PLIST="${SYSTEM_AGENT_PLIST}"
LABEL="${LAUNCHD_LABEL}"
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister"
[ -x "$LSREGISTER" ] && "$LSREGISTER" -f "$APP" >/dev/null 2>&1 || true
chmod 644 "$PLIST" 2>/dev/null || true
${CONSOLE_USERS}
console_users | while read -r uid name; do
  home=$(dscl . -read "/Users/$name" NFSHomeDirectory 2>/dev/null | awk '{ print $2 }')
  # A self-install's per-user agent carries the same label and would double up: retire it.
  if [ -n "$home" ] && [ -f "$home/Library/LaunchAgents/$LABEL.plist" ]; then
    launchctl bootout "gui/$uid/$LABEL" >/dev/null 2>&1 || true
    rm -f "$home/Library/LaunchAgents/$LABEL.plist"
  fi
  launchctl bootout "gui/$uid/$LABEL" >/dev/null 2>&1 || true
  launchctl bootstrap "gui/$uid" "$PLIST" >/dev/null 2>&1 || true
done
exit 0
`;
}

/** Shipped inside the bundle: `sudo /Applications/Metermark.app/Contents/Resources/uninstall.sh [--keep-data]`. */
export function renderUninstall(): string {
  return `#!/bin/bash
# Metermark — remove the fleet install (docs/mdm.md §7).
#   sudo ${APP_PATH}/Contents/Resources/uninstall.sh [--keep-data]
# Unloads the agent for every logged-in user, deletes the app, the system LaunchAgent, the /usr/local/bin
# symlink and the package receipt, and — unless --keep-data — each user's ~/.metermark and logs.
# Data already synced stays in the organization until an admin deletes it.
set -u
if [ "$(id -u)" -ne 0 ]; then echo "run with sudo" >&2; exit 1; fi
KEEP_DATA=0; for a in "$@"; do [ "$a" = "--keep-data" ] && KEEP_DATA=1; done
APP="${APP_PATH}"
PLIST="${SYSTEM_AGENT_PLIST}"
LABEL="${LAUNCHD_LABEL}"
LINK="${PATH_LINK}"
${CONSOLE_USERS}
console_users | while read -r uid name; do
  launchctl bootout "gui/$uid/$LABEL" >/dev/null 2>&1 || true
done
rm -f "$PLIST"
if [ -L "$LINK" ] && [ "$(readlink "$LINK")" = "${APP_BINARY}" ]; then rm -f "$LINK"; fi
rm -rf "$APP"
pkgutil --forget "${PKG_IDENTIFIER}" >/dev/null 2>&1 || true
for home in /Users/*; do
  [ -d "$home" ] || continue
  rm -f "$home/Library/LaunchAgents/$LABEL.plist"
  if [ "$KEEP_DATA" -eq 0 ]; then
    rm -rf "$home/.metermark" "$home/Library/Logs/Metermark"
  fi
done
echo "Metermark is uninstalled."
exit 0
`;
}

/** Sign the staged bundle: Developer ID when configured, ad-hoc otherwise (Login Items then reads the name and icon). */
function signBundle(app: string, identity: string | null): string {
  const args = identity
    ? ["codesign", "--force", "--deep", "--sign", identity, "--identifier", BUNDLE_ID, "--options", "runtime", "--timestamp", app]
    : ["codesign", "--force", "--deep", "--sign", "-", "--identifier", BUNDLE_ID, app];
  run(args);
  return identity ? `bundle signed as ${identity}` : "bundle ad-hoc signed";
}

export async function buildPkg(o: PkgOptions): Promise<PkgResult> {
  if (process.platform !== "darwin") throw new Error("the fleet package can only be built on macOS (pkgbuild, productbuild)");
  if (o.binaries.length === 0) throw new Error("buildPkg: at least one darwin binary is required");
  for (const b of o.binaries) if (!existsSync(b)) throw new Error(`buildPkg: no such binary ${b}`);
  const codesignIdentity = o.codesignIdentity ?? null;
  const installerIdentity = o.installerIdentity ?? null;
  const notaryProfile = o.notaryProfile ?? null;

  mkdirSync(o.out, { recursive: true });
  const stage = join(o.out, `pkg-stage-${o.version}`);
  rmSync(stage, { recursive: true, force: true });
  const root = join(stage, "root");
  const scripts = join(stage, "scripts");
  const app = join(root, "Applications", `${BUNDLE_NAME}.app`);
  mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
  mkdirSync(join(app, "Contents", "Resources"), { recursive: true });
  mkdirSync(join(root, "Library", "LaunchAgents"), { recursive: true });
  mkdirSync(join(root, "usr", "local", "bin"), { recursive: true });
  mkdirSync(scripts, { recursive: true });

  // the bundle: universal when two architectures were built
  const binary = join(app, "Contents", "MacOS", BUNDLE_EXECUTABLE);
  const universal = o.binaries.length > 1;
  if (universal) run(["lipo", "-create", ...o.binaries, "-output", binary]);
  else writeFileSync(binary, readFileSync(o.binaries[0]));
  chmodSync(binary, 0o755);
  writeFileSync(join(app, "Contents", "Info.plist"), renderInfoPlist(o.version));
  const icon = o.icon ?? ICON_OUT;
  if (existsSync(icon)) writeFileSync(join(app, "Contents", "Resources", `${BUNDLE_NAME}.icns`), readFileSync(icon));
  writeFileSync(join(app, "Contents", "Resources", "uninstall.sh"), renderUninstall(), { mode: 0o755 });
  chmodSync(join(app, "Contents", "Resources", "uninstall.sh"), 0o755);
  const signature = signBundle(app, codesignIdentity);

  // the system LaunchAgent and the PATH symlink
  writeFileSync(join(root, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`), renderSystemAgentPlist(), { mode: 0o644 });
  symlinkSync(APP_BINARY, join(root, "usr", "local", "bin", "metermark"));

  // install scripts
  writeFileSync(join(scripts, "preinstall"), renderPreinstall(), { mode: 0o755 });
  writeFileSync(join(scripts, "postinstall"), renderPostinstall(), { mode: 0o755 });
  chmodSync(join(scripts, "preinstall"), 0o755);
  chmodSync(join(scripts, "postinstall"), 0o755);

  // Extended attributes on staged files (provenance, quarantine) would ship as AppleDouble entries in the payload.
  try { run(["xattr", "-cr", root]); } catch { /* best effort */ }

  // Notarize the bundle itself when a notary profile exists (the ticket is stapled into the bundle, so
  // both the .app.zip and the package carry it). Untested path until the profile exists.
  let appSignature = signature;
  if (codesignIdentity && notaryProfile) {
    const submit = join(stage, `${BUNDLE_NAME}-notarize.zip`);
    run(["ditto", "-c", "-k", "--keepParent", app, submit]);
    run(["xcrun", "notarytool", "submit", submit, "--keychain-profile", notaryProfile, "--wait"]);
    run(["xcrun", "stapler", "staple", app]);
    rmSync(submit, { force: true });
    appSignature += ", notarized and stapled";
  }
  // The bundle on its own: what setup/update download (manifest key darwin-app).
  const appZip = join(o.out, `${BUNDLE_NAME}-${o.version}.app.zip`);
  rmSync(appZip, { force: true });
  run(["ditto", "-c", "-k", "--keepParent", app, appZip]);
  const appSha = sha256(appZip);
  writeFileSync(`${appZip}.sha256`, `${appSha}  ${basename(appZip)}\n`);

  // component package → product archive
  const componentPlist = join(stage, "component.plist");
  writeFileSync(componentPlist, renderComponentPlist());
  const component = join(stage, `${BUNDLE_NAME}-component.pkg`);
  run([
    "pkgbuild", "--root", root, "--scripts", scripts, "--component-plist", componentPlist,
    "--identifier", PKG_IDENTIFIER, "--version", o.version, "--install-location", "/", "--ownership", "recommended", component,
  ]);
  const distribution = join(stage, "distribution.xml");
  writeFileSync(distribution, renderDistribution(o.version, component));
  const pkg = join(o.out, `${BUNDLE_NAME}-${o.version}.pkg`);
  rmSync(pkg, { force: true });
  const productArgs = ["productbuild", "--distribution", distribution, "--package-path", stage, "--version", o.version];
  if (installerIdentity) productArgs.push("--sign", installerIdentity, "--timestamp");
  run([...productArgs, pkg]);
  let signed = installerIdentity ? `${appSignature}; package signed as ${installerIdentity}` : `${appSignature}; package unsigned`;
  if (installerIdentity && codesignIdentity && notaryProfile) {
    run(["xcrun", "notarytool", "submit", pkg, "--keychain-profile", notaryProfile, "--wait"]);
    run(["xcrun", "stapler", "staple", pkg]);
    signed += ", notarized and stapled";
  }
  if (!o.keepStage) rmSync(stage, { recursive: true, force: true });
  const sha = sha256(pkg);
  writeFileSync(`${pkg}.sha256`, `${sha}  ${basename(pkg)}\n`);
  return { pkg, sha256: sha, size: statSync(pkg).size, signature: signed, universal, app: { zip: appZip, sha256: appSha, size: statSync(appZip).size } };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const binaries: string[] = [];
  for (let i = 0; i < argv.length; i += 1) if (argv[i] === "--binary" && argv[i + 1]) binaries.push(argv[i + 1]);
  const versionArg = argv.includes("--version") ? argv[argv.indexOf("--version") + 1] : null;
  const version = versionArg || (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version;
  const out = argv.includes("--out") ? argv[argv.indexOf("--out") + 1] : join(ROOT, "dist", "pkg");
  if (binaries.length === 0) {
    console.error("usage: bun run scripts/pkg.ts --binary <darwin build> [--binary <other arch>] [--version X.Y.Z] [--out dir]");
    process.exit(2);
  }
  buildPkg({
    version, binaries, out, keepStage: argv.includes("--keep-stage"),
    codesignIdentity: process.env.METERMARK_CODESIGN_IDENTITY || null,
    installerIdentity: process.env.METERMARK_INSTALLER_IDENTITY || null,
    notaryProfile: process.env.METERMARK_NOTARY_PROFILE || null,
  }).then((r) => {
    console.log(`${r.pkg}: ${(r.size / 1024 / 1024).toFixed(1)} MB · sha256 ${r.sha256.slice(0, 12)}… · ${r.universal ? "universal" : "single architecture"} · ${r.signature}`);
    console.log(`${r.app.zip}: ${(r.app.size / 1024 / 1024).toFixed(1)} MB · sha256 ${r.app.sha256.slice(0, 12)}… · the signed bundle (darwin-app)`);
  }).catch((e) => { console.error((e as Error).message); process.exit(1); });
}
