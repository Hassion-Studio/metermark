#!/usr/bin/env bun
/**
 * bun run scripts/serve-release.ts --dir dist/release/<version> [--port 8765] [--version X.Y.Z]
 *
 * A stand-in for a server's download routes, serving a local build: what CI points the installers
 * (`METERMARK_SITE`) and the agent (`METERMARK_ENDPOINT`) at. It reads what `bun run release --build …` left in the directory
 * and answers the same paths the site does (site/lib/install/manifest.ts):
 *
 *   GET /download/manifest.json[?version=…]           { version, published_at, assets: { <key>: { url, sha256, size } } }
 *   GET /download/metermark-<platform>[.sha256]       the binary (the .exe on Windows) or its checksum line
 *   GET /download/Metermark.app.zip|.pkg|.msi[.sha256]
 *   GET /releases/<version>/<file>                    the asset URLs the manifest hands out
 *
 * `--version` overrides the version the manifest claims (the files keep their names), which is how a
 * self-update test offers the running build as "newer". Plain HTTP on the loopback address only —
 * the agent accepts loopback asset URLs for exactly this (src/update.ts assetUrlOk).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const argv = process.argv.slice(2);
const arg = (k: string, d?: string) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);
const dir = resolve(arg("--dir", "dist/release")!);
const port = Number(arg("--port", "8765"));
if (!existsSync(dir)) { console.error(`serve-release: no such directory ${dir}`); process.exit(2); }

type Key = "darwin-arm64" | "darwin-x64" | "linux-x64" | "windows-x64" | "darwin-app" | "darwin-pkg" | "windows-msi";
const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-x64", "windows-x64"] as const;

/** The manifest key for a file name, or null for sidecars and strangers. */
export function keyOf(name: string): Key | null {
  const bin = /^metermark-(darwin-arm64|darwin-x64|linux-x64|windows-x64)(?:\.exe)?$/.exec(name);
  if (bin) return bin[1] as Key;
  if (/^Metermark-.+\.app\.zip$/.test(name)) return "darwin-app";
  if (/^Metermark-.+\.pkg$/.test(name)) return "darwin-pkg";
  if (/^Metermark-.+\.msi$/.test(name)) return "windows-msi";
  return null;
}

function sha256(path: string): string {
  const h = new Bun.CryptoHasher("sha256");
  h.update(readFileSync(path));
  return h.digest("hex");
}

const files = new Map<Key, string>();
for (const name of readdirSync(dir)) {
  const k = keyOf(name);
  if (k) files.set(k, join(dir, name));
}
if (!files.size) { console.error(`serve-release: nothing to serve under ${dir}`); process.exit(2); }
const version = arg("--version") ?? (basename(dir).match(/^\d+\.\d+\.\d+/) ? basename(dir) : "0.0.0");

interface Asset { url: string; sha256: string; size: number }
const origin = `http://127.0.0.1:${port}`;
const asset = (k: Key): Asset => {
  const f = files.get(k)!;
  return { url: `${origin}/releases/${version}/${basename(f)}`, sha256: sha256(f), size: statSync(f).size };
};

const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/install" || url.pathname === "/install.ps1") { // what site/lib/install/serve.ts does
      const script = url.pathname === "/install" ? "install.sh" : "install.ps1";
      const text = readFileSync(join(import.meta.dir, "..", "site", "lib", "install", script), "utf8");
      return new Response(text.replaceAll("__METERMARK_SITE__", origin), { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    if (url.pathname === "/download/manifest.json") {
      const assets: Partial<Record<Key, Asset>> = {};
      for (const k of files.keys()) assets[k] = asset(k);
      return Response.json({ version, published_at: new Date().toISOString(), assets });
    }
    const dl = /^\/download\/(.+?)(\.sha256)?$/.exec(url.pathname);
    if (dl) {
      const [, name, sum] = dl;
      const k: Key | null = (PLATFORMS as readonly string[]).includes(name.replace(/^metermark-/, "").replace(/\.exe$/, "")) && name.startsWith("metermark-")
        ? (name.replace(/^metermark-/, "").replace(/\.exe$/, "") as Key)
        : name === "Metermark.app.zip" ? "darwin-app" : name === "Metermark.pkg" ? "darwin-pkg" : name === "Metermark.msi" ? "windows-msi" : null;
      const f = k && files.get(k);
      if (!f) return new Response("not found", { status: 404 });
      if (sum) return new Response(`${sha256(f)}  ${basename(f)}\n`, { headers: { "content-type": "text/plain" } });
      return new Response(Bun.file(f), { headers: { "content-type": "application/octet-stream" } });
    }
    const rel = /^\/releases\/[^/]+\/([^/]+?)(\.sha256)?$/.exec(url.pathname);
    if (rel) {
      const f = [...files.values()].find((p) => basename(p) === rel[1]);
      if (!f) return new Response("not found", { status: 404 });
      if (rel[2]) return new Response(`${sha256(f)}  ${basename(f)}\n`, { headers: { "content-type": "text/plain" } });
      return new Response(Bun.file(f), { headers: { "content-type": "application/octet-stream" } });
    }
    return new Response("not found", { status: 404 });
  },
});
console.log(`serve-release: ${dir} as version ${version} at http://127.0.0.1:${server.port} (${[...files.keys()].join(", ")})`);
