/**
 * GET /download/manifest.json            → the latest release manifest (cached 5 minutes)
 * GET /download/metermark-<platform>        → 302 to the latest binary for that platform
 *                                             (darwin-arm64, darwin-x64, linux-x64, windows-x64)
 * GET /download/metermark-<platform>.sha256 → 302 to its checksum
 * GET /download/Metermark.app.zip           → 302 to the signed macOS bundle the agent installs (+ .sha256)
 * GET /download/Metermark.pkg | .msi        → 302 to the latest fleet package (+ .sha256)
 *
 * Add ?version=<v> to any of them to pin a release. 502/503 with a JSON error when the release cannot be read, 404 for anything else. The install scripts and the agent's self-update depend on these
 * paths staying stable; the store behind them is RELEASE_BASE_URL (lib/install/manifest.ts).
 */
import { NextResponse } from "next/server";
import { assetUrl, loadManifest, MANIFEST_TTL_SECONDS, parseAssetName, ReleaseUnavailable } from "@/lib/install/manifest";

export const runtime = "nodejs";

const CACHE = { "cache-control": `public, max-age=${MANIFEST_TTL_SECONDS}, s-maxage=${MANIFEST_TTL_SECONDS}` } as const;

export async function GET(req: Request, ctx: { params: Promise<{ asset: string }> }) {
  const { asset } = await ctx.params;
  const version = new URL(req.url).searchParams.get("version");
  const build = asset === "manifest.json" ? null : parseAssetName(asset);
  if (asset !== "manifest.json" && !build) {
    return NextResponse.json({ error: "not_found", message: "no such download; see /docs/self-install (binaries) or /docs/mdm (fleet packages)" }, { status: 404 });
  }
  try {
    const manifest = await loadManifest({ version });
    if (asset === "manifest.json") return NextResponse.json(manifest, { headers: CACHE });
    const url = assetUrl(manifest, asset);
    if (!url) return NextResponse.json({ error: "not_found", message: `release ${manifest.version} has no build named ${asset}` }, { status: 404 });
    return NextResponse.redirect(url, { status: 302, headers: CACHE });
  } catch (err) {
    if (err instanceof ReleaseUnavailable) {
      return NextResponse.json({ error: "release_unavailable", message: err.message }, { status: err.status, headers: { "cache-control": "no-store" } });
    }
    throw err;
  }
}
