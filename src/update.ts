/**
 * Self-update. The site publishes `GET <endpoint>/download/manifest.json` describing the latest release
 * (built by scripts/release.ts); the agent compares it with its baked version, downloads the asset for
 * this platform, verifies the SHA-256, and swaps the binary in place — write beside it, rename over it,
 * so a half-downloaded file can never become the running program.
 *
 * On macOS the release also carries `darwin-app`, the app bundle signed with the Developer ID
 * (`Metermark-<version>.app.zip`). When it is there the whole bundle is swapped from it, untouched,
 * and the PATH symlink keeps pointing into it — that is the only way the release signature survives,
 * since re-signing locally would replace it (src/bundle.ts). Without it, or when it fails to verify,
 * the binary is swapped as on any other platform and the bundle is re-assembled ad-hoc as before.
 *
 * `METERMARK_UPDATE_CHANNEL=managed` (or `update_channel: managed` in config.json) turns this off: a fleet
 * tool owns the version then.
 */
import { chmodSync, copyFileSync, existsSync, renameSync, rmSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { endpointUrl, type FetchLike } from "./auth.ts";
import {
  bundleDir, bundleSignature, describeSignature, installSignedBundle, installedBundleBinary, resolveBinary, sameFile, signBundle,
  type BundleResult, type Sh,
} from "./bundle.ts";
import { binaryPath, effectiveConfig, managedBinDir } from "./config.ts";
import { VERSION, compareVersions } from "./version.ts";

export type PlatformKey = "darwin-arm64" | "darwin-x64" | "linux-x64" | "windows-x64";
export const PLATFORMS: PlatformKey[] = ["darwin-arm64", "darwin-x64", "linux-x64", "windows-x64"];
/** Everything the agent reads from a manifest: the binaries, plus the signed macOS bundle. */
export type AssetKey = PlatformKey | "darwin-app";
export const ASSET_KEYS: AssetKey[] = [...PLATFORMS, "darwin-app"];

export interface ManifestAsset { url: string; sha256: string; size: number }
export interface Manifest { version: string; published_at: string; assets: Partial<Record<AssetKey, ManifestAsset>> }

export function platformKey(platform = process.platform, arch = process.arch): PlatformKey | null {
  if (platform === "darwin" && arch === "arm64") return "darwin-arm64";
  if (platform === "darwin" && arch === "x64") return "darwin-x64";
  if (platform === "linux" && arch === "x64") return "linux-x64";
  if (platform === "win32" && arch === "x64") return "windows-x64";
  return null;
}

/**
 * Put `tmp` in place of `bin`. POSIX renames over a running program (it keeps its old inode);
 * Windows refuses to delete or overwrite a running .exe but allows renaming it, so there the
 * running file is moved aside to `<bin>.old` first and removed on the next update.
 */
export function swapBinary(tmp: string, bin: string, platform: NodeJS.Platform = process.platform): void {
  if (platform !== "win32") { renameSync(tmp, bin); return; }
  const old = `${bin}.old`;
  try { if (existsSync(old)) unlinkSync(old); } catch { /* a previous version may still be exiting; try again next time */ }
  if (existsSync(bin)) renameSync(bin, old);
  try { renameSync(tmp, bin); }
  catch (e) { if (!existsSync(bin) && existsSync(old)) renameSync(old, bin); throw e; }
}

/** Assets are fetched over TLS, except from a loopback server (the CI harness serves a local build over plain HTTP). */
export function assetUrlOk(url: string): boolean {
  return /^https:\/\//.test(url) || /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\//.test(url);
}

export function parseManifest(json: unknown): Manifest {
  const m = json as Partial<Manifest> | null;
  if (!m || typeof m.version !== "string" || !m.assets || typeof m.assets !== "object") throw new Error("release manifest is not in the expected shape");
  const assets: Manifest["assets"] = {};
  for (const k of ASSET_KEYS) {
    const a = (m.assets as Record<string, Partial<ManifestAsset> | undefined>)[k];
    if (!a) continue;
    if (typeof a.url !== "string" || !assetUrlOk(a.url) || typeof a.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(a.sha256)) {
      throw new Error(`release manifest: asset ${k} is malformed`);
    }
    assets[k] = { url: a.url, sha256: a.sha256.toLowerCase(), size: Number(a.size) || 0 };
  }
  return { version: m.version, published_at: typeof m.published_at === "string" ? m.published_at : "", assets };
}

/** The latest release, or — with `version` — that release's own manifest (`?version=`, kept by the site per release). */
export async function fetchManifest(endpoint = endpointUrl(), f: FetchLike = fetch, timeoutMs = 15_000, version?: string): Promise<Manifest> {
  const url = `${endpoint}/download/manifest.json${version ? `?version=${encodeURIComponent(version)}` : ""}`;
  const res = await f(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`could not read the release manifest (${res.status} from ${url})`);
  return parseManifest(await res.json());
}

export function sha256Hex(bytes: Uint8Array): string {
  const h = new Bun.CryptoHasher("sha256");
  h.update(bytes);
  return h.digest("hex");
}

/** Download the asset next to `dest`, verify it, and return the temporary path. Throws (and cleans up) on any mismatch. */
export async function downloadVerified(asset: ManifestAsset, dest: string, f: FetchLike = fetch): Promise<string> {
  const res = await f(asset.url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`download failed (${res.status})`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const sum = sha256Hex(bytes);
  if (sum !== asset.sha256) throw new Error(`checksum mismatch: expected ${asset.sha256.slice(0, 12)}…, got ${sum.slice(0, 12)}…`);
  if (asset.size && bytes.byteLength !== asset.size) throw new Error(`size mismatch: expected ${asset.size} bytes, got ${bytes.byteLength}`);
  const tmp = `${dest}.new`;
  await Bun.write(tmp, bytes);
  chmodSync(tmp, 0o755);
  return tmp;
}

// ---------- the signed bundle ----------

/** Where the signed bundle goes and how it is checked; tests inject every piece. */
export interface SignedAppDeps {
  fetch?: FetchLike;
  dir?: string;
  binDir?: string | null;
  register?: boolean;
  sh?: Sh;
  unzip?: (zip: string, into: string) => void;
  /** The platform the decision is made for (default `process.platform`). */
  os?: NodeJS.Platform;
}

/** Download `darwin-app` for `version`, verify the checksum and the signature, and swap the bundle in. */
export async function installSignedApp(asset: ManifestAsset, version: string, deps: SignedAppDeps = {}): Promise<BundleResult> {
  const dir = deps.dir ?? bundleDir();
  const tmp = await downloadVerified(asset, join(dirname(dir), `Metermark-${version}.app.zip`), deps.fetch);
  try {
    return installSignedBundle({ zip: tmp, dir, binDir: deps.binDir, register: deps.register, sh: deps.sh, unzip: deps.unzip });
  } finally {
    rmSync(tmp, { force: true });
  }
}

export type UpdateOutcome =
  | { status: "managed" }
  | { status: "not-compiled"; current: string }
  | { status: "unsupported"; platform: string }
  | { status: "up-to-date"; current: string; healed?: string; heal_error?: string }
  | { status: "available"; current: string; latest: string }
  | { status: "updated"; from: string; to: string; path: string; bundle?: string };

export interface UpdateOptions {
  check?: boolean;
  endpoint?: string;
  fetch?: FetchLike;
  currentVersion?: string;
  /** Override the binary to replace (tests). */
  binary?: string | null;
  channel?: "stable" | "managed";
  platform?: PlatformKey | null;
  /** Manifest fetch timeout (status uses a short one). */
  timeoutMs?: number;
  /** Touch the macOS bundle after the swap (default on; tests turn it off). */
  bundle?: boolean;
  /**
   * When already up to date: replace an ad-hoc bundle with the release's signed one if the manifest
   * offers it for this version. `metermark run` asks once per version (agent.ts), `metermark update` always.
   */
  heal?: boolean;
  /** The bundle's location and tools (tests). */
  app?: SignedAppDeps;
}

const msg = (e: unknown) => (e as Error).message.slice(0, 160);

export async function selfUpdate(o: UpdateOptions = {}): Promise<UpdateOutcome> {
  const channel = o.channel ?? effectiveConfig().update_channel;
  if (channel === "managed") return { status: "managed" };
  const current = o.currentVersion ?? VERSION;
  // Through the PATH symlink the real file is the bundle's binary: replace that, and the link stays valid.
  const bin = o.binary === undefined ? (binaryPath() ? resolveBinary(binaryPath()!) : null) : o.binary;
  const plat = o.platform === undefined ? platformKey() : o.platform;
  if (!plat) return { status: "unsupported", platform: `${process.platform}-${process.arch}` };
  const manifest = await fetchManifest(o.endpoint, o.fetch, o.timeoutMs);
  const app = o.app ?? {};
  const os = app.os ?? process.platform;
  const dir = app.dir ?? bundleDir();
  // The bundle is only ever touched for the real running binary: an explicit `binary` (tests, tooling) never does,
  // unless the test hands over the bundle's own location through `app`.
  const touchBundle = o.bundle !== false && os === "darwin" && (o.binary === undefined || o.app !== undefined);
  const cmp = current === "dev" ? 1 : compareVersions(manifest.version, current);
  if (cmp <= 0) {
    const out: UpdateOutcome = { status: "up-to-date", current };
    const signed = manifest.assets["darwin-app"];
    if (o.heal && cmp === 0 && touchBundle && signed && installedBundleBinary(dir, os) && bundleSignature(dir, app.sh).kind !== "developer-id") {
      try { out.healed = describeSignature((await installSignedApp(signed, manifest.version, { ...app, fetch: app.fetch ?? o.fetch })).signature); }
      catch (e) { out.heal_error = msg(e); }
    }
    return out;
  }
  if (o.check || !bin) {
    if (!bin) return { status: "not-compiled", current };
    return { status: "available", current, latest: manifest.version };
  }

  // 1. macOS with a bundle: the signed bundle from the release replaces the whole install at once.
  let bundleNote: string | undefined;
  let binaryDone = false;
  const bundled = touchBundle ? installedBundleBinary(dir, os) : null;
  const viaBundle = !!bundled && sameFile(bin, bundled);
  const viaBin = bin === join(app.binDir ?? managedBinDir(), "metermark");
  const signed = touchBundle ? manifest.assets["darwin-app"] : undefined;
  if (signed && (bundled || viaBin)) {
    try {
      const r = await installSignedApp(signed, manifest.version, { ...app, fetch: app.fetch ?? o.fetch });
      bundleNote = describeSignature(r.signature);
      binaryDone = viaBundle || viaBin; // the PATH entry now points into the new bundle
    } catch (e) {
      bundleNote = `ad-hoc signed · signed build not used: ${msg(e)}`;
    }
  }

  // 2. Everyone else (and the fallback): the binary for this platform, swapped in place.
  if (!binaryDone) {
    const asset = manifest.assets[plat];
    if (!asset) throw new Error(`release ${manifest.version} has no build for ${plat}`);
    const tmp = await downloadVerified(asset, bin, o.fetch);
    try {
      if (existsSync(bin)) statSync(dirname(bin)); // the directory must be writable for the rename; surface a clear error otherwise
      swapBinary(tmp, bin);
    } catch (e) {
      if (existsSync(tmp)) unlinkSync(tmp);
      throw new Error(`could not replace ${bin}: ${(e as Error).message}`);
    }
    if (touchBundle && bundled && !bundleNote?.startsWith("signed by")) {
      // A binary run from somewhere else (not through the bundle) still keeps the scheduled copy current.
      if (!viaBundle) {
        try { copyFileSync(bin, `${bundled}.new`); renameSync(`${bundled}.new`, bundled); } catch { /* the schedule keeps the old version until the next setup */ }
      }
      if (app.register !== false) signBundle(dir, undefined, app.sh);
      bundleNote ??= "ad-hoc signed";
    }
  }
  return { status: "updated", from: current, to: manifest.version, path: bin, ...(bundleNote ? { bundle: bundleNote } : {}) };
}

export function describeUpdate(r: UpdateOutcome): string {
  switch (r.status) {
    case "managed": return "updates are managed by your organization (update_channel: managed); nothing to do";
    case "not-compiled": return `running from source (${r.current}); self-update applies to the installed binary only`;
    case "unsupported": return `no release build for ${r.platform}`;
    case "up-to-date": return `metermark ${r.current} is the latest release${r.healed ? `; Metermark.app replaced with the release build (${r.healed})` : r.heal_error ? `; signed bundle not installed: ${r.heal_error}` : ""}`;
    case "available": return `metermark ${r.latest} is available (you have ${r.current}); run \`metermark update\``;
    case "updated": return `updated ${r.from} → ${r.to} at ${r.path}${r.bundle ? ` · Metermark.app ${r.bundle}` : ""}`;
  }
}
