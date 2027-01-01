import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveConfig, managedSummary } from "./config.ts";
import { authSource, configuredApiKey } from "./auth.ts";
import { __setManagedPrefsForTests, coerceManaged, identityMapOf, managedPlistPaths, readManagedPrefs, readPlistJson, MANAGED_DOMAIN } from "./managed.ts";

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "metermark-managed-")); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); __setManagedPrefsForTests(null); });

/** The payload an admin uploads (mdm.md §3), as XML; MDM stores it as a binary plist, which plutil reads the same way. */
const PROFILE = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>enrollment_key</key><string>mm_enroll_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef</string>
  <key>endpoint</key><string>https://metermark.example/</string>
  <key>user_email</key><string>dana@corp.example</string>
  <key>sync_interval_minutes</key><integer>30</integer>
  <key>content_mode</key><string>metadata</string>
  <key>update_channel</key><string>managed</string>
  <key>collectors</key><array><string>claude-code-local</string><string>cursor-local</string></array>
  <key>identity_map</key><dict><key>people</key><array><dict><key>person</key><string>Dana</string><key>canonical</key><string>dana@corp.example</string><key>emails</key><array><string>dana@home.example</string></array></dict></array></dict>
  <key>PayloadType</key><string>ai.metermark.agent</string>
  <key>something_unknown</key><true/>
</dict>
</plist>
`;

describe("managed preferences", () => {
  test("the two macOS locations, per-user first", () => {
    expect(managedPlistPaths("dana", "/Library/Managed Preferences")).toEqual([
      `/Library/Managed Preferences/dana/${MANAGED_DOMAIN}.plist`, `/Library/Managed Preferences/${MANAGED_DOMAIN}.plist`,
    ]);
  });

  test("only documented keys, with their documented types; anything else is ignored", () => {
    const c = coerceManaged({
      enrollment_key: " mm_enroll_x ", endpoint: "https://x.example//", user_email: "a@b.c", sync_interval_minutes: "45", content_mode: "bogus",
      update_channel: "managed", log_level: "debug", collectors: "codex-local, cursor-local", PayloadType: "x", identity_map: "{\"people\":[{\"canonical\":\"a@b.c\"}]}",
    });
    expect(c).toEqual({
      enrollment_key: "mm_enroll_x", endpoint: "https://x.example", user_email: "a@b.c", sync_interval_minutes: 45,
      update_channel: "managed", log_level: "debug", collectors: ["codex-local", "cursor-local"], identity_map: { people: [{ person: "a@b.c", canonical: "a@b.c", emails: [], team: null }] },
    });
    expect(coerceManaged({ sync_interval_minutes: -1, collectors: [], content_mode: 3 })).toEqual({});
    expect(identityMapOf("not json")).toBeUndefined();
    expect(identityMapOf({ people: "nope" })).toBeUndefined();
  });

  test.skipIf(process.platform !== "darwin")("plutil reads an XML or binary plist; missing files read as nothing managed", () => {
    const xml = join(dir, `${MANAGED_DOMAIN}.plist`);
    writeFileSync(xml, PROFILE);
    const bin = join(dir, "binary.plist");
    Bun.spawnSync(["plutil", "-convert", "binary1", "-o", bin, xml]);
    for (const file of [xml, bin]) {
      const raw = readPlistJson(file);
      expect(raw?.user_email).toBe("dana@corp.example");
      expect(raw?.sync_interval_minutes).toBe(30);
    }
    expect(readPlistJson(join(dir, "missing.plist"))).toBeNull();
    writeFileSync(join(dir, "junk.plist"), "not a plist");
    expect(readPlistJson(join(dir, "junk.plist"))).toBeNull();
    const prefs = readManagedPrefs({ paths: [join(dir, "missing.plist"), bin] });
    expect(prefs.files).toEqual([bin]);
    expect(prefs.values).toEqual({
      enrollment_key: "mm_enroll_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef", endpoint: "https://metermark.example", user_email: "dana@corp.example",
      sync_interval_minutes: 30, content_mode: "metadata", update_channel: "managed", collectors: ["claude-code-local", "cursor-local"],
      identity_map: { people: [{ person: "Dana", canonical: "dana@corp.example", emails: ["dana@home.example"], team: null }] },
    });
  });

  test("the per-user payload wins over the computer-level one, key by key; off macOS nothing is read", () => {
    const user = join(dir, "user", `${MANAGED_DOMAIN}.plist`);
    const computer = join(dir, `${MANAGED_DOMAIN}.plist`);
    mkdirSync(join(dir, "user"), { recursive: true });
    writeFileSync(user, "x"); writeFileSync(computer, "x"); // existence is what matters; the reader is injected
    const read = (file: string) => (file === user ? { user_email: "per-user@example.test", content_mode: "samples" } : { user_email: "computer@example.test", endpoint: "https://fleet.example", content_mode: "metadata" });
    const prefs = readManagedPrefs({ paths: [user, computer], read });
    expect(prefs.values).toEqual({ user_email: "per-user@example.test", content_mode: "samples", endpoint: "https://fleet.example" });
    expect(prefs.files).toEqual([user, computer]);
    expect(readManagedPrefs({ platform: "linux" })).toEqual({ values: {}, files: [] });
  });

  test("a managed value cannot be overridden by the environment or config.json, and status can say which are managed", () => {
    const managed = { values: { endpoint: "https://fleet.example", user_email: "fleet@example.test", enrollment_key: "mm_enroll_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef", sync_interval_minutes: 0 }, files: ["/Library/Managed Preferences/ai.metermark.agent.plist"] };
    const env = { METERMARK_ENDPOINT: "https://env.example", METERMARK_USER_EMAIL: "env@example.test", METERMARK_API_KEY: "mm_live_ENVENVENVENVENVENVENVENVENVENVEN", METERMARK_SYNC_INTERVAL: "5", METERMARK_CONTENT: "metadata" };
    const cfg = effectiveConfig(env, { endpoint: "https://file.example", update_channel: "managed", log_level: "debug" }, managed);
    expect(cfg.endpoint).toBe("https://fleet.example");
    expect(cfg.user_email).toBe("fleet@example.test");
    expect(cfg.enrollment_key).toBe("mm_enroll_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef");
    expect(cfg.sync_interval_minutes).toBe(0);
    expect(cfg.content_mode).toBe("metadata"); // env, nothing managed
    expect(cfg.update_channel).toBe("managed"); // file
    expect(cfg.sources).toMatchObject({ endpoint: "managed", user_email: "managed", enrollment_key: "managed", sync_interval_minutes: "managed", content_mode: "env", update_channel: "file", log_level: "file", collectors: "default", classify_since: "default" });
    expect(cfg.managed_files).toEqual(managed.files);
    expect(managedSummary(cfg)).toEqual([
      { key: "endpoint", value: "https://fleet.example" }, { key: "enrollment_key", value: "mm_enroll_AB…" },
      { key: "user_email", value: "fleet@example.test" }, { key: "sync_interval_minutes", value: "0" },
    ]);
    // the agent presents the managed enrollment key, and says so
    expect(configuredApiKey(cfg)).toBe("mm_enroll_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef");
    expect(authSource(cfg)).toEqual({ kind: "enrollment_key", prefix: "mm_enroll_AB", managed: true });
    // without a fleet, the environment then the file then the defaults, as before
    const plain = effectiveConfig(env, { endpoint: "https://file.example" }, { values: {}, files: [] });
    expect(plain.endpoint).toBe("https://env.example");
    expect(plain.sources.endpoint).toBe("env");
    expect(managedSummary(plain)).toEqual([]);
    expect(authSource(plain)).toEqual({ kind: "api_key", prefix: "mm_live_ENVE", managed: false });
  });
});
