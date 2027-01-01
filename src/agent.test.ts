import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareVersions } from "./version.ts";
import { effectiveConfig, readConfigFile, updateConfigFile } from "./config.ts";
import { envVar } from "./env.ts";
import { renderLaunchdPlist, renderSystemdUnits } from "./schedule.ts";
import { parseManifest, platformKey, selfUpdate, sha256Hex } from "./update.ts";
import { BACKLOG_PER_RUN, EXIT, CAPPED_BACKFILL, backfillBounds, exitCodeFor, healDue, quotaCheckDue, labelsUnlimited, runBounds, runCycle, shouldCheckForUpdate, updateCheckDue } from "./agent.ts";
import { bundleBinary, renderInfoPlist, type Sh } from "./bundle.ts";
import { fileLogger, rotateIfNeeded } from "./log.ts";
import { ApiRequestError, NotSignedInError, QuotaExceededError } from "./api.ts";
import { LoginError } from "./auth.ts";
import { openDb, saveClassification, upsertSession } from "./db.ts";
import { emptyRecord } from "@metermark/core/schema";
import { ME, cannedLabel, startStub, type Stub } from "./test/stub-endpoint.ts";

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "metermark-agent-")); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("version", () => {
  test("compares numerically, pre-releases below releases", () => {
    expect(compareVersions("0.1.0", "0.1.0")).toBe(0);
    expect(compareVersions("0.2.0", "0.10.0")).toBeLessThan(0);
    expect(compareVersions("v1.0.0", "0.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0-beta.1", "1.0.0")).toBeLessThan(0);
  });
});

describe("environment prefix", () => {
  test("only METERMARK_ is read; empty counts as unset", () => {
    expect(envVar("THING", { METERMARK_THING: "new", MTRMRK_THING: "old" })).toBe("new");
    expect(envVar("THING", { MTRMRK_THING: "old" })).toBeUndefined();
    expect(envVar("THING", { METERMARK_THING: "" })).toBeUndefined();
    expect(envVar("THING", {})).toBeUndefined();
  });
});

describe("config precedence", () => {
  test("environment over file over defaults; the file is written 0600", () => {
    const path = join(dir, "config.json");
    updateConfigFile({ endpoint: "https://file.example", sync_interval_minutes: 30, update_channel: "managed" }, path);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readConfigFile(path).sync_interval_minutes).toBe(30);
    const c = effectiveConfig({ METERMARK_ENDPOINT: "https://env.example", METERMARK_SYNC_INTERVAL: "5" }, readConfigFile(path));
    expect(c.endpoint).toBe("https://env.example");
    expect(c.sync_interval_minutes).toBe(5);
    expect(c.update_channel).toBe("managed");
    expect(c.content_mode).toBe("samples");
    const d = effectiveConfig({}, {});
    expect(d.sync_interval_minutes).toBe(15);
    expect(d.update_channel).toBe("stable");
    updateConfigFile({ update_channel: undefined }, path);
    expect(readConfigFile(path).update_channel).toBeUndefined();
  });
});

describe("schedule files", () => {
  const spec = { command: ["/Users/me/.metermark/bin/metermark", "run"], intervalMinutes: 15, stdoutPath: "/Users/me/Library/Logs/Metermark/launchd.log" };
  test("launchd plist runs the binary at load and every 900 s", () => {
    const p = renderLaunchdPlist(spec);
    expect(p).toContain("<string>ai.metermark.agent</string>");
    expect(p).toContain("<string>/Users/me/.metermark/bin/metermark</string>\n    <string>run</string>");
    expect(p).toContain("<key>StartInterval</key>\n  <integer>900</integer>");
    expect(p).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(renderLaunchdPlist({ ...spec, intervalMinutes: 0.5 })).toContain("<integer>60</integer>"); // never below a minute
    expect(renderLaunchdPlist({ ...spec, command: ["/a b/metermark", "run"] })).toContain("<string>/a b/metermark</string>");
    expect(p).toContain("<key>StandardOutPath</key>");
    // the fleet package's system LaunchAgent has no per-user log path and names the bundle Login Items should show
    const fleet = renderLaunchdPlist({ command: ["/Applications/Metermark.app/Contents/MacOS/Metermark", "run"], intervalMinutes: 15, bundleId: "ai.metermark.agent" });
    expect(fleet).not.toContain("StandardOutPath");
    expect(fleet).toContain("<key>AssociatedBundleIdentifiers</key>\n  <array>\n    <string>ai.metermark.agent</string>");
    expect(fleet).toContain("<string>/Applications/Metermark.app/Contents/MacOS/Metermark</string>\n    <string>run</string>");
  });
  test("systemd units are a oneshot service and a persistent timer", () => {
    const u = renderSystemdUnits(spec);
    expect(u.service).toContain("ExecStart=/Users/me/.metermark/bin/metermark run");
    expect(u.service).toContain("Type=oneshot");
    expect(u.timer).toContain("OnUnitActiveSec=15min");
    expect(u.timer).toContain("Persistent=true");
    expect(renderSystemdUnits({ ...spec, command: ["/a b/metermark", "run"] }).service).toContain('ExecStart="/a b/metermark" run');
  });
});

describe("exit codes", () => {
  test("map the documented conditions", () => {
    expect(exitCodeFor(new NotSignedInError("x"))).toBe(EXIT.notSignedIn);
    expect(exitCodeFor(new LoginError("expired"))).toBe(EXIT.revoked);
    expect(exitCodeFor(new ApiRequestError(401, "unauthenticated", "no"))).toBe(EXIT.revoked);
    expect(exitCodeFor(new ApiRequestError(503, null, "down"))).toBe(EXIT.unreachable);
    expect(exitCodeFor(new TypeError("fetch failed"))).toBe(EXIT.unreachable);
    expect(exitCodeFor(new QuotaExceededError("https://x", { used: 50, limit: 50, resets_at: "2026-10-01T00:00:00.000Z" }))).toBe(EXIT.quota);
  });
});

describe("backfill and update cadence", () => {
  test("a monthly limit labels two weeks and twenty sessions; no limit labels everything", () => {
    const now = Date.parse("2026-09-15T00:00:00.000Z");
    const free = backfillBounds({ quota: { used: 0, limit: 50, resets_at: "2026-10-01T00:00:00.000Z" } }, now);
    expect(free).toEqual({ since: "2026-09-01T00:00:00.000Z", limit: CAPPED_BACKFILL.maxSessions });
    expect(backfillBounds({ quota: { used: 0, limit: null, resets_at: "2026-10-01T00:00:00.000Z" } }, now)).toEqual({ limit: BACKLOG_PER_RUN });
  });
  test("a scheduled run labels new work under a monthly limit and works through the backlog without one", () => {
    const base = { last_run_at: "", last_exit: 0, version: "x" };
    const cfg = { classify_since: "2026-09-11T00:00:00.000Z" };
    // never learned: capped
    expect(labelsUnlimited(null)).toBe(false);
    expect(runBounds(cfg, null)).toEqual({ since: cfg.classify_since });
    // learned a cap: new work only
    expect(runBounds(cfg, { ...base, quota_limit: 50, plan_checked_at: "2026-09-12T00:00:00.000Z" })).toEqual({ since: cfg.classify_since });
    // learned no cap: the backlog, newest first, so many per run
    const unlimited = { ...base, quota_limit: null, plan_checked_at: "2026-09-12T00:00:00.000Z" };
    expect(labelsUnlimited(unlimited)).toBe(true);
    expect(runBounds(cfg, unlimited)).toEqual({ limit: BACKLOG_PER_RUN });
    // before setup ever ran there is nothing to bound
    expect(runBounds({}, null)).toBeUndefined();
  });
  test("the limit is learned once, then refreshed daily", () => {
    const now = Date.parse("2026-09-15T12:00:00.000Z");
    expect(quotaCheckDue(null, now)).toBe(true);
    expect(quotaCheckDue({ last_run_at: "", last_exit: 0, version: "x", plan_checked_at: "2026-09-15T01:00:00.000Z" }, now)).toBe(false);
    expect(quotaCheckDue({ last_run_at: "", last_exit: 0, version: "x", plan_checked_at: "2026-09-14T11:00:00.000Z" }, now)).toBe(true);
  });
  test("the manifest is consulted at most once a day", () => {
    const now = Date.parse("2026-09-15T12:00:00.000Z");
    expect(updateCheckDue(null, now)).toBe(true);
    expect(updateCheckDue({ last_run_at: "", last_exit: 0, version: "x", last_update_check_at: "2026-09-15T01:00:00.000Z" }, now)).toBe(false);
    expect(updateCheckDue({ last_run_at: "", last_exit: 0, version: "x", last_update_check_at: "2026-09-14T11:00:00.000Z" }, now)).toBe(true);
    // an idle run still checks: a quiet machine must take a release that re-derives its transcripts
    const stale = { last_run_at: "", last_exit: 0, version: "x", last_update_check_at: "2026-09-14T11:00:00.000Z" };
    expect(shouldCheckForUpdate({ code: EXIT.ok, idle: true }, { update_channel: "stable" }, true, stale, now)).toBe(true);
    expect(shouldCheckForUpdate({ code: EXIT.ok, idle: false }, { update_channel: "stable" }, true, null, now)).toBe(true);
    expect(shouldCheckForUpdate({ code: EXIT.quota, idle: false }, { update_channel: "stable" }, true, null, now)).toBe(false);
    expect(shouldCheckForUpdate({ code: EXIT.ok, idle: true }, { update_channel: "managed" }, true, null, now)).toBe(false);
    expect(shouldCheckForUpdate({ code: EXIT.ok, idle: true }, { update_channel: "stable" }, false, null, now)).toBe(false);
    expect(shouldCheckForUpdate({ code: EXIT.ok, idle: true }, { update_channel: "stable" }, true, { ...stale, last_update_check_at: "2026-09-15T01:00:00.000Z" }, now)).toBe(false);
  });
});

describe("run cycle", () => {
  let stub: Stub;
  const saved: Record<string, string | undefined> = {};
  const KEYS = ["METERMARK_DB", "METERMARK_ENDPOINT", "METERMARK_API_KEY", "METERMARK_CONFIG", "METERMARK_CREDENTIALS"];
  beforeAll(() => {
    stub = startStub();
    for (const k of KEYS) saved[k] = process.env[k];
    process.env.METERMARK_DB = join(dir, "cycle", "metermark.db");
    process.env.METERMARK_ENDPOINT = stub.url;
    process.env.METERMARK_API_KEY = "mm_test_key";
    process.env.METERMARK_CONFIG = join(dir, "cycle", "config.json");
    process.env.METERMARK_CREDENTIALS = join(dir, "cycle", "credentials.json");
  });
  afterAll(() => { stub.stop(); for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
  const cfg = () => ({ ...effectiveConfig(), collectors: [] as string[] }); // no local taps: import finds nothing

  test("nothing new means no requests at all", async () => {
    const lines: string[] = [];
    const before = stub.requests.length;
    const r = await runCycle({ root: dir, log: (l) => lines.push(l), cfg: cfg(), quiet: true });
    expect(r.idle).toBe(true);
    expect(r.code).toBe(EXIT.ok);
    expect(stub.requests.length).toBe(before);
    expect(lines.at(-1)).toContain("no requests made");
    expect(JSON.parse(readFileSync(join(dir, "cycle", "state.json"), "utf8")).idle).toBe(true);
  });

  test("a labeled row waiting to sync is uploaded without a classify call", async () => {
    const db = openDb(join(dir, "cycle", "metermark.db"));
    const rec = emptyRecord("cycle-1", "claude-code-local");
    upsertSession(db, { ...rec, human_turns: 0 });
    saveClassification(db, "cycle-1", cannedLabel("cycle-1"));
    db.close();
    const r = await runCycle({ root: dir, log: () => {}, cfg: cfg(), quiet: true });
    expect(r.idle).toBe(false);
    expect(r.code).toBe(EXIT.ok);
    expect(r.synced).toBe(1);
    expect(stub.classifyRequests().length).toBe(0);
    expect(stub.received.sessions.map((s) => s.session_id)).toEqual(["cycle-1"]);
    // and the next run is idle again
    const again = await runCycle({ root: dir, log: () => {}, cfg: cfg(), quiet: true });
    expect(again.idle).toBe(true);
  });

  test("the screen sees each stage in order: import → classify (skipped) → sync, or idle", async () => {
    const events: string[] = [];
    const view = new Proxy({}, { get: (_, name: string) => (...args: unknown[]) => { events.push(name === "importStart" ? `importStart:${(args[0] as string[]).length}` : name); } }) as never;
    const idle = await runCycle({ root: dir, log: () => {}, cfg: cfg(), quiet: true, view });
    expect(idle.idle).toBe(true);
    expect(events).toEqual(["importStart:0", "importDone", "idle"]);
    events.length = 0;
    const db = openDb(join(dir, "cycle", "metermark.db"));
    upsertSession(db, { ...emptyRecord("cycle-2", "claude-code-local"), human_turns: 0 });
    saveClassification(db, "cycle-2", cannedLabel("cycle-2"));
    db.close();
    const r = await runCycle({ root: dir, log: () => {}, cfg: cfg(), quiet: true, view });
    expect(r.synced).toBe(1);
    expect(events).toEqual(["importStart:0", "importDone", "classifySkipped", "syncStart", "syncDone"]);
  });
});

describe("log", () => {
  test("appends with a timestamp and rotates at the limit", () => {
    const path = join(dir, "agent.log");
    const log = fileLogger({ path, level: "info" });
    log.info("hello"); log.debug("hidden");
    const text = readFileSync(path, "utf8");
    expect(text).toMatch(/^\d{4}-\d{2}-\d{2}T.*info  hello\n$/);
    writeFileSync(path, "x".repeat(200));
    expect(rotateIfNeeded(path, 100)).toBe(true);
    expect(existsSync(`${path}.1`)).toBe(true);
    expect(existsSync(path)).toBe(false);
  });
});

describe("update", () => {
  test("platform key and manifest validation", () => {
    expect(platformKey("darwin", "arm64")).toBe("darwin-arm64");
    expect(platformKey("win32", "x64")).toBe("windows-x64");
    expect(platformKey("win32", "arm64")).toBeNull();
    expect(() => parseManifest({ version: 1 })).toThrow("expected shape");
    expect(() => parseManifest({ version: "0.1.0", assets: { "linux-x64": { url: "http://insecure", sha256: "ab" } } })).toThrow("malformed");
    const m = parseManifest({ version: "0.1.0", published_at: "now", assets: { "linux-x64": { url: "https://b/x", sha256: "A".repeat(64), size: "12" } } });
    expect(m.assets["linux-x64"]).toEqual({ url: "https://b/x", sha256: "a".repeat(64), size: 12 });
  });

  test("selfUpdate downloads, verifies, and swaps the binary; a bad checksum leaves it untouched", async () => {
    const bin = join(dir, "metermark");
    writeFileSync(bin, "#!/bin/sh\necho old\n"); chmodSync(bin, 0o755);
    const fresh = new TextEncoder().encode("#!/bin/sh\necho new\n");
    const good = sha256Hex(fresh);
    const manifestFor = (sha: string) => ({ version: "9.9.9", published_at: "now", assets: { "darwin-arm64": { url: "https://blob.example/releases/9.9.9/metermark-darwin-arm64", sha256: sha, size: fresh.byteLength } } });
    let served = manifestFor(good);
    const fakeFetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.endsWith("/download/manifest.json")) return new Response(JSON.stringify(served), { status: 200 });
      if (u.includes("/releases/9.9.9/")) return new Response(fresh, { status: 200 });
      return new Response("nope", { status: 404 });
    }) as typeof fetch;
    const base = { endpoint: "https://site.example", fetch: fakeFetch, binary: bin, channel: "stable" as const, platform: "darwin-arm64" as const, bundle: false };

    expect(await selfUpdate({ ...base, currentVersion: "9.9.9" })).toEqual({ status: "up-to-date", current: "9.9.9" });
    expect(await selfUpdate({ ...base, currentVersion: "0.1.0", check: true })).toEqual({ status: "available", current: "0.1.0", latest: "9.9.9" });
    expect(await selfUpdate({ ...base, currentVersion: "0.1.0", channel: "managed" })).toEqual({ status: "managed" });

    served = manifestFor("0".repeat(64));
    await expect(selfUpdate({ ...base, currentVersion: "0.1.0" })).rejects.toThrow("checksum mismatch");
    expect(readFileSync(bin, "utf8")).toContain("echo old");
    expect(existsSync(`${bin}.new`)).toBe(false);

    served = manifestFor(good);
    const r = await selfUpdate({ ...base, currentVersion: "0.1.0" });
    expect(r).toEqual({ status: "updated", from: "0.1.0", to: "9.9.9", path: bin });
    expect(readFileSync(bin, "utf8")).toContain("echo new");
    expect(statSync(bin).mode & 0o111).toBeTruthy();
  });

  test("a manifest may carry the signed macOS bundle", () => {
    const m = parseManifest({ version: "0.1.5", published_at: "now", assets: { "darwin-arm64": { url: "https://b/x", sha256: "a".repeat(64), size: 1 }, "darwin-app": { url: "https://b/Metermark-0.1.5.app.zip", sha256: "B".repeat(64), size: "2" } } });
    expect(m.assets["darwin-app"]).toEqual({ url: "https://b/Metermark-0.1.5.app.zip", sha256: "b".repeat(64), size: 2 });
    expect(() => parseManifest({ version: "0.1.5", assets: { "darwin-app": { url: "https://b/z", sha256: "nope" } } })).toThrow("darwin-app is malformed");
  });

  test("macOS: the signed bundle replaces the whole install; a bad archive falls back to the binary; an ad-hoc install heals once per version", async () => {
    const DEV_ID = "Authority=Developer ID Application: Example Studio, Inc. (ABCDE12345)\nAuthority=Apple Root CA";
    const ADHOC = "Signature=adhoc";
    const home = join(dir, "mac");
    const binDir = join(home, ".metermark", "bin");
    const app = join(home, "Applications", "Metermark.app");
    const bundleApp = (root: string, body: string) => {
      const a = join(root, "Metermark.app");
      mkdirSync(join(a, "Contents", "MacOS"), { recursive: true });
      writeFileSync(join(a, "Contents", "Info.plist"), renderInfoPlist("0.1.5"));
      writeFileSync(bundleBinary(a), body); chmodSync(bundleBinary(a), 0o755);
      return root;
    };
    bundleApp(join(home, "Applications"), "#!/bin/sh\necho 0.1.4 adhoc\n");
    mkdirSync(binDir, { recursive: true });
    symlinkSync(bundleBinary(app), join(binDir, "metermark"));
    const release = bundleApp(join(dir, "mac-release"), "#!/bin/sh\necho 0.1.5 signed\n");
    const zipBytes = new TextEncoder().encode("zip-of-the-signed-bundle");
    const binBytes = new TextEncoder().encode("#!/bin/sh\necho 0.1.5 plain\n");
    const requested: string[] = [];
    let zipSha = sha256Hex(zipBytes);
    const served = () => ({ version: "0.1.5", published_at: "now", assets: {
      "darwin-arm64": { url: "https://blob.example/releases/0.1.5/metermark-darwin-arm64", sha256: sha256Hex(binBytes), size: binBytes.byteLength },
      "darwin-app": { url: "https://blob.example/releases/0.1.5/Metermark-0.1.5.app.zip", sha256: zipSha, size: zipBytes.byteLength },
    } });
    const fakeFetch = (async (url: string | URL | Request) => {
      const u = String(url); requested.push(u);
      if (u.includes("/download/manifest.json")) return new Response(JSON.stringify(served()), { status: 200 });
      if (u.endsWith(".app.zip")) return new Response(zipBytes, { status: 200 });
      if (u.endsWith("metermark-darwin-arm64")) return new Response(binBytes, { status: 200 });
      return new Response("nope", { status: 404 });
    }) as typeof fetch;
    const signCalls: string[][] = [];
    const sh: Sh = (cmd) => {
      if (cmd.includes("--sign")) signCalls.push(cmd);
      if (cmd[1] === "-dv") return { ok: true, out: cmd[cmd.length - 1].includes(".staging-") ? DEV_ID : ADHOC };
      return { ok: true, out: "" };
    };
    const unzip = (_zip: string, into: string) => cpSync(release, into, { recursive: true });
    const deps = { os: "darwin" as const, dir: app, binDir, register: false, sh, unzip };
    const base = { endpoint: "https://site.example", fetch: fakeFetch, binary: bundleBinary(app), channel: "stable" as const, platform: "darwin-arm64" as const, app: deps };

    // 1. an update: the signed bundle is swapped in, the PATH link still points into it, the binary is never downloaded, nothing is re-signed
    expect(await selfUpdate({ ...base, currentVersion: "0.1.4" })).toEqual({ status: "updated", from: "0.1.4", to: "0.1.5", path: bundleBinary(app), bundle: "signed by Example Studio, Inc." });
    expect(readFileSync(bundleBinary(app), "utf8")).toContain("0.1.5 signed");
    expect(readlinkSync(join(binDir, "metermark"))).toBe(bundleBinary(app));
    expect(requested.some((u) => u.endsWith("metermark-darwin-arm64"))).toBe(false);
    expect(signCalls).toEqual([]);

    // 2. a corrupt archive: the binary is downloaded and swapped as on any platform, and the note says why
    zipSha = "0".repeat(64);
    const fallback = await selfUpdate({ ...base, currentVersion: "0.1.4" });
    expect(fallback.status).toBe("updated");
    expect((fallback as { bundle?: string }).bundle).toContain("signed build not used: checksum mismatch");
    expect(readFileSync(bundleBinary(app), "utf8")).toContain("0.1.5 plain");
    expect(requested.filter((u) => u.endsWith("metermark-darwin-arm64")).length).toBe(1);

    // 3. up to date but ad-hoc: only `heal` swaps the signed bundle in
    zipSha = sha256Hex(zipBytes);
    expect(await selfUpdate({ ...base, currentVersion: "0.1.5" })).toEqual({ status: "up-to-date", current: "0.1.5" });
    expect(readFileSync(bundleBinary(app), "utf8")).toContain("0.1.5 plain");
    expect(await selfUpdate({ ...base, currentVersion: "0.1.5", heal: true })).toEqual({ status: "up-to-date", current: "0.1.5", healed: "signed by Example Studio, Inc." });
    expect(readFileSync(bundleBinary(app), "utf8")).toContain("0.1.5 signed");

    // 4. the run loop asks once per version
    expect(healDue(null, "0.1.5")).toBe(true);
    expect(healDue({ last_run_at: "", last_exit: 0, version: "0.1.5", signed_bundle_version: "0.1.4" }, "0.1.5")).toBe(true);
    expect(healDue({ last_run_at: "", last_exit: 0, version: "0.1.5", signed_bundle_version: "0.1.5" }, "0.1.5")).toBe(false);
  });
});
