/**
 * The customer install path on the site: the installer script, the release manifest and download
 * redirects, and the empty-state copy that points at them. No database, no network: fetch is faked.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { GET as installGet } from "@/app/install/route";
import { GET as installPs1Get } from "@/app/install.ps1/route";
import { GET as downloadGet } from "@/app/download/[asset]/route";
import { emptyHint } from "@/lib/dashboard/access";
import { REPO_URL } from "@/lib/repo";
import { assetUrl, loadManifest, parseAssetName, releaseBaseUrl, type ReleaseManifest } from "@/lib/install/manifest";

const SCRIPT_PATH = path.join(process.cwd(), "lib", "install", "install.sh");
const script = readFileSync(SCRIPT_PATH, "utf8");
const PS1_PATH = path.join(process.cwd(), "lib", "install", "install.ps1");
const ps1 = readFileSync(PS1_PATH, "utf8");

const manifest: ReleaseManifest = {
  version: "0.3.0",
  published_at: "2026-09-11T00:00:00.000Z",
  assets: {
    "darwin-arm64": { url: "https://git.example/releases/download/v0.3.0/metermark-darwin-arm64", sha256: "a".repeat(64), size: 60_000_000 },
    "linux-x64": { url: "https://git.example/releases/download/v0.3.0/metermark-linux-x64", sha256: "b".repeat(64), size: 61_000_000 },
    "windows-x64": { url: "https://git.example/releases/download/v0.3.0/metermark-windows-x64.exe", sha256: "c".repeat(64), size: 116_000_000 },
    "darwin-app": { url: "https://git.example/releases/download/v0.3.0/Metermark-0.3.0.app.zip", sha256: "f".repeat(64), size: 45_000_000 },
    "darwin-pkg": { url: "https://git.example/releases/download/v0.3.0/Metermark-0.3.0.pkg", sha256: "d".repeat(64), size: 120_000_000 },
    "windows-msi": { url: "https://git.example/releases/download/v0.3.0/Metermark-0.3.0.msi", sha256: "e".repeat(64), size: 60_000_000 },
  },
};

const fakeFetch = (routes: Record<string, () => Response>): typeof fetch =>
  (async (input: string | URL | Request) => {
    const url = String(input);
    const hit = routes[url];
    return hit ? hit() : new Response("not found", { status: 404 });
  }) as typeof fetch;

const withEnv = async <T,>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> => {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) { prev[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
};

describe("install script", () => {
  test("is valid POSIX sh and pins the branded download URLs", () => {
    const r = Bun.spawnSync(["sh", "-n", SCRIPT_PATH]);
    expect(r.exitCode).toBe(0);
    expect(script.startsWith("#!/bin/sh")).toBe(true);
    expect(script).toContain("set -eu");
    expect(script).toContain('SITE="${METERMARK_SITE:-__METERMARK_SITE__}"');
    expect(script).toContain('"$SITE/download/manifest.json"');
    expect(script).toContain('"$SITE/download/metermark-$PLATFORM"');
    expect(script).toContain('"$SITE/download/metermark-$PLATFORM.sha256"');
    expect(script).toContain("shasum -a 256");
    expect(script).toContain("sha256sum");
    expect(script).toContain('exec "$BIN" setup');
    expect(script).toContain("METERMARK_NO_SETUP");
    expect(script).toContain("METERMARK_INSTALL_VERSION");
    expect(script).toContain('PREFIX="${METERMARK_HOME:-$HOME/.metermark}"');
    expect(script).toContain('BIN="$BIN_DIR/metermark"');
    expect(script).toContain("METERMARK_API_KEY");
    expect(script).not.toMatch(/^\s*sudo\b/m); // never escalates; "sudo" only appears in the comment saying so
    expect(script).not.toMatch(/mtrmrk|MTRMRK/);
    for (const p of ["darwin-arm64", "darwin-x64", "linux-x64"]) expect(script).toContain(p);
    expect(script).toContain("irm $SITE/install.ps1 | iex"); // Git Bash / MSYS users are pointed at the Windows installer
  });

  test("GET /install serves it as plain text, uncached, with this server's address filled in", async () => {
    await withEnv({ APP_BASE_URL: undefined }, async () => {
      const res = installGet(new Request("https://mm.example.com/install"));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(res.headers.get("cache-control")).toBe("no-store");
      const text = await res.text();
      expect(text).toBe(script.replaceAll("__METERMARK_SITE__", "https://mm.example.com"));
      expect(text).toContain('SITE="${METERMARK_SITE:-https://mm.example.com}"');
      expect(text).toContain("export METERMARK_ENDPOINT=");
    });
  });

  test("an address that is not a plain origin is never written into the script", async () => {
    for (const bad of ['https://x.test/$(id)', 'https://x.test";id;"', "https://x.test/`id`", "https://x.test/path", "javascript:alert(1)"]) {
      await withEnv({ APP_BASE_URL: bad }, async () => {
        const res = installGet(new Request("https://mm.example.com/install"));
        const text = await res.text();
        if (res.status === 200) expect(text).not.toContain("id");
        else expect(res.status).toBe(500);
      });
    }
  });
});

describe("Windows install script", () => {
  test("mirrors the shell installer: branded URLs, checksum, user-scope install, PATH, setup hand-off, no exit under iex", () => {
    expect(ps1.startsWith("#Requires -Version 5.1")).toBe(true);
    expect(ps1).toContain('$ErrorActionPreference = "Stop"');
    expect(ps1).toContain('irm __METERMARK_SITE__/install.ps1 | iex');
    expect(ps1).toContain('"$Site/download/manifest.json"');
    expect(ps1).toContain('"$Site/download/metermark-$Platform"');
    expect(ps1).toContain('"$Site/download/metermark-$Platform.sha256"');
    expect(ps1).toContain('$Platform = "windows-x64"');
    expect(ps1).toContain("Get-FileHash -Path $Exe -Algorithm SHA256");
    expect(ps1).toContain('Join-Path $LocalApp "Metermark"'); // %LOCALAPPDATA%\Metermark, the agent's home on Windows
    expect(ps1).toContain('Join-Path $BinDir "metermark.exe"');
    expect(ps1).toContain('[Environment]::SetEnvironmentVariable("Path", $NewPath, "User")');
    expect(ps1).toContain("& $Bin setup");
    expect(ps1).toContain("METERMARK_NO_SETUP");
    expect(ps1).toContain("METERMARK_INSTALL_VERSION");
    expect(ps1).toContain("METERMARK_API_KEY");
    expect(ps1).not.toMatch(/Start-Process[^\n]*-Verb RunAs/); // never elevates
    expect(ps1).not.toMatch(/mtrmrk|MTRMRK/);
    // `exit` only when run as a file: under `irm | iex` it would close the user's terminal
    for (const line of ps1.split("\n").filter((l) => /^\s*exit\b/.test(l) || /\bexit\s+\$/.test(l))) expect(line).toContain("$PSCommandPath");
    expect(ps1).toContain('throw "metermark-install-failed"');
    // ASCII-only so every console code page renders it
    expect(/[^\x00-\x7f]/.test(ps1)).toBe(false);
  });

  test("GET /install.ps1 serves it as plain text with the address filled in", async () => {
    await withEnv({ APP_BASE_URL: "http://192.168.1.20:3000" }, async () => {
      const res = installPs1Get(new Request("http://localhost/install.ps1"));
      expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(await res.text()).toBe(ps1.replaceAll("__METERMARK_SITE__", "http://192.168.1.20:3000"));
    });
  });
});

describe("release manifest", () => {
  test("releases come from this project's GitHub page unless RELEASE_BASE_URL says otherwise", () => {
    expect(releaseBaseUrl({})).toBe(`${REPO_URL}/releases`);
    expect(releaseBaseUrl({ RELEASE_BASE_URL: " https://git.example/releases/ " })).toBe("https://git.example/releases");
  });

  test("loads the latest or a pinned version and rejects bad shapes", async () => {
    const f = fakeFetch({
      "https://git.example/releases/latest/download/manifest.json": () => Response.json(manifest),
      "https://git.example/releases/download/v0.2.9/manifest.json": () => Response.json({ ...manifest, version: "0.2.9" }),
      "https://git.example/releases/download/vbroken/manifest.json": () => Response.json({ nope: true }),
    });
    const env = { RELEASE_BASE_URL: "https://git.example/releases" };
    expect((await loadManifest({ env, fetchImpl: f })).version).toBe("0.3.0");
    expect((await loadManifest({ env, fetchImpl: f, version: "0.2.9" })).version).toBe("0.2.9");
    await expect(loadManifest({ env, fetchImpl: f, version: "broken" })).rejects.toThrow("malformed");
    await expect(loadManifest({ env, fetchImpl: f, version: "9.9.9" })).rejects.toMatchObject({ status: 503 });
    await expect(loadManifest({ env, fetchImpl: f, version: "../etc" })).rejects.toThrow("invalid version");
  });

  test("asset names map to platform builds, fleet packages, and their checksums", () => {
    expect(parseAssetName("metermark-darwin-arm64")).toEqual({ key: "darwin-arm64", checksum: false });
    expect(parseAssetName("metermark-linux-x64.sha256")).toEqual({ key: "linux-x64", checksum: true });
    expect(parseAssetName("metermark-windows-x64")).toEqual({ key: "windows-x64", checksum: false });
    expect(parseAssetName("metermark-windows-x64.exe")).toEqual({ key: "windows-x64", checksum: false });
    expect(parseAssetName("metermark-windows-x64.sha256")).toEqual({ key: "windows-x64", checksum: true });
    expect(parseAssetName("metermark-windows-arm64")).toBeNull();
    expect(parseAssetName("Metermark.app.zip")).toEqual({ key: "darwin-app", checksum: false });
    expect(parseAssetName("Metermark.app.zip.sha256")).toEqual({ key: "darwin-app", checksum: true });
    expect(parseAssetName("Metermark.app")).toBeNull();
    expect(parseAssetName("Metermark.pkg")).toEqual({ key: "darwin-pkg", checksum: false });
    expect(parseAssetName("Metermark.msi.sha256")).toEqual({ key: "windows-msi", checksum: true });
    expect(parseAssetName("metermark.pkg")).toBeNull();
    expect(parseAssetName("../secret")).toBeNull();
    expect(assetUrl(manifest, "metermark-darwin-arm64")).toBe("https://git.example/releases/download/v0.3.0/metermark-darwin-arm64");
    expect(assetUrl(manifest, "metermark-darwin-arm64.sha256")).toBe("https://git.example/releases/download/v0.3.0/metermark-darwin-arm64.sha256");
    expect(assetUrl(manifest, "metermark-windows-x64")).toBe("https://git.example/releases/download/v0.3.0/metermark-windows-x64.exe");
    expect(assetUrl(manifest, "metermark-windows-x64.sha256")).toBe("https://git.example/releases/download/v0.3.0/metermark-windows-x64.exe.sha256");
    expect(assetUrl(manifest, "Metermark.msi")).toBe("https://git.example/releases/download/v0.3.0/Metermark-0.3.0.msi");
    expect(assetUrl(manifest, "Metermark.pkg.sha256")).toBe("https://git.example/releases/download/v0.3.0/Metermark-0.3.0.pkg.sha256");
    expect(assetUrl(manifest, "Metermark.app.zip")).toBe("https://git.example/releases/download/v0.3.0/Metermark-0.3.0.app.zip");
    expect(assetUrl(manifest, "Metermark.app.zip.sha256")).toBe("https://git.example/releases/download/v0.3.0/Metermark-0.3.0.app.zip.sha256");
    expect(assetUrl(manifest, "metermark-darwin-x64")).toBeNull(); // not in this release
  });
});

describe("GET /download/[asset]", () => {
  const call = (asset: string, query = "") => downloadGet(new Request(`https://mm.example.com/download/${asset}${query}`), { params: Promise.resolve({ asset }) });

  test("503 with a clear error when nothing has been released yet", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = fakeFetch({});
    try {
      const r = await call("manifest.json");
      expect(r.status).toBe(503);
      expect((await r.json()).error).toBe("release_unavailable");
    } finally { globalThis.fetch = realFetch; }
  });

  test("serves the manifest and redirects assets to the store", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = fakeFetch({ "https://git.example/releases/latest/download/manifest.json": () => Response.json(manifest) });
    try {
      await withEnv({ RELEASE_BASE_URL: "https://git.example/releases" }, async () => {
        const m = await call("manifest.json");
        expect(m.status).toBe(200);
        expect(m.headers.get("cache-control")).toContain("max-age=300");
        expect((await m.json()).version).toBe("0.3.0");
        const bin = await call("metermark-darwin-arm64");
        expect(bin.status).toBe(302);
        expect(bin.headers.get("location")).toBe("https://git.example/releases/download/v0.3.0/metermark-darwin-arm64");
        const sum = await call("metermark-linux-x64.sha256");
        expect(sum.headers.get("location")).toBe("https://git.example/releases/download/v0.3.0/metermark-linux-x64.sha256");
        const exe = await call("metermark-windows-x64");
        expect(exe.status).toBe(302);
        expect(exe.headers.get("location")).toBe("https://git.example/releases/download/v0.3.0/metermark-windows-x64.exe");
        const msi = await call("Metermark.msi");
        expect(msi.headers.get("location")).toBe("https://git.example/releases/download/v0.3.0/Metermark-0.3.0.msi");
        expect((await call("Metermark.pkg.sha256")).headers.get("location")).toBe("https://git.example/releases/download/v0.3.0/Metermark-0.3.0.pkg.sha256");
        expect((await call("metermark-darwin-x64")).status).toBe(404); // no build in this release
        expect((await call("evil")).status).toBe(404);
      });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

});

describe("empty-state copy", () => {
  test("the hint carries the install command, never repository commands", () => {
    const hint = emptyHint({ sessions: [], usageDays: [], last_import: null } as never, "https://mm.example.com")!;
    expect(hint).toContain("curl -fsSL https://mm.example.com/install | sh");
    expect(hint).toContain("https://mm.example.com/docs/self-install");
    expect(hint).not.toContain("bun run");
  });
});
