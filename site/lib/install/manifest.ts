/**
 * The agent's release manifest, published with the binaries as a GitHub release (scripts/release.ts):
 *
 *   RELEASE_BASE_URL/latest/download/manifest.json          the latest release
 *   RELEASE_BASE_URL/download/v<version>/manifest.json      a pinned one
 *
 * RELEASE_BASE_URL is a GitHub `…/releases` page: this project's unless a fork that builds its own
 * agent sets it. The server puts stable URLs on top: /download/manifest.json,
 * /download/metermark-<platform>[.sha256] for the install scripts and self-update,
 * /download/Metermark.app.zip[.sha256] for the macOS bundle, and /download/Metermark.pkg|.msi[.sha256]
 * for fleet tools.
 */
import { REPO_URL } from "@/lib/repo";

export const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-x64", "windows-x64"] as const;
export type Platform = (typeof PLATFORMS)[number];
/** The signed macOS bundle and the fleet packages, keyed as the release script lists them. */
export const PACKAGES = ["darwin-app", "darwin-pkg", "windows-msi"] as const;
export type Package = (typeof PACKAGES)[number];
export type AssetKey = Platform | Package;

export interface ManifestAsset { url: string; sha256: string; size: number }
export interface ReleaseManifest { version: string; published_at: string; assets: Partial<Record<AssetKey, ManifestAsset>> }

type Env = Record<string, string | undefined>;

export const MANIFEST_TTL_SECONDS = 300;

export function releaseBaseUrl(env: Env = process.env): string {
  return env.RELEASE_BASE_URL?.trim().replace(/\/+$/, "") || `${REPO_URL}/releases`;
}

export class ReleaseUnavailable extends Error {
  constructor(message: string, public readonly status: 502 | 503 = 503) { super(message); }
}

function isManifest(x: unknown): x is ReleaseManifest {
  if (!x || typeof x !== "object") return false;
  const m = x as Record<string, unknown>;
  return typeof m.version === "string" && typeof m.published_at === "string" && !!m.assets && typeof m.assets === "object";
}

/** Fetches the manifest: the latest release, or a pinned version's copy at `<version>/manifest.json`. */
export async function loadManifest(opts: { version?: string | null; env?: Env; fetchImpl?: typeof fetch } = {}): Promise<ReleaseManifest> {
  const base = releaseBaseUrl(opts.env ?? process.env);
  const version = opts.version?.trim();
  if (version && !/^[0-9A-Za-z._-]{1,64}$/.test(version)) throw new ReleaseUnavailable("invalid version", 503);
  const url = version ? `${base}/download/v${version}/manifest.json` : `${base}/latest/download/manifest.json`;
  const f = opts.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await f(url, { headers: { accept: "application/json" }, next: { revalidate: MANIFEST_TTL_SECONDS } } as RequestInit);
  } catch (err) {
    throw new ReleaseUnavailable(`release store unreachable: ${err instanceof Error ? err.message : String(err)}`, 502);
  }
  if (!res.ok) throw new ReleaseUnavailable(`release store answered ${res.status} for ${version ? `version ${version}` : "the latest release"}`, res.status === 404 ? 503 : 502);
  const body = (await res.json().catch(() => null)) as unknown;
  if (!isManifest(body)) throw new ReleaseUnavailable("release manifest is malformed", 502);
  return body;
}

/**
 * `metermark-darwin-arm64`, `metermark-windows-x64[.exe]`, `Metermark.app.zip`, `Metermark.pkg`,
 * `Metermark.msi` — each optionally followed by `.sha256` — to the manifest key, and whether the
 * checksum was asked for.
 */
export function parseAssetName(name: string): { key: AssetKey; checksum: boolean } | null {
  const bin = /^metermark-(darwin-arm64|darwin-x64|linux-x64|windows-x64)(?:\.exe)?(\.sha256)?$/.exec(name);
  if (bin) return { key: bin[1] as Platform, checksum: Boolean(bin[2]) };
  const app = /^Metermark\.app\.zip(\.sha256)?$/.exec(name);
  if (app) return { key: "darwin-app", checksum: Boolean(app[1]) };
  const pkg = /^Metermark\.(pkg|msi)(\.sha256)?$/.exec(name);
  if (pkg) return { key: pkg[1] === "pkg" ? "darwin-pkg" : "windows-msi", checksum: Boolean(pkg[2]) };
  return null;
}

/** Where a named asset lives for this manifest, or null when the release has no build for it. */
export function assetUrl(manifest: ReleaseManifest, name: string): string | null {
  const parsed = parseAssetName(name);
  if (!parsed) return null;
  const a = manifest.assets[parsed.key];
  if (!a?.url) return null;
  return parsed.checksum ? `${a.url}.sha256` : a.url;
}
