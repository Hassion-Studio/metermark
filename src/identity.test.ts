import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyRecord } from "@metermark/core/schema";
import { effectiveConfig } from "./config.ts";
import { healAttribution, listAliases, openDb, recordAlias, upsertSession } from "./db.ts";
import { describeIdentitySource, identityRules, loadIdentityMap, resolveIdentity, type IdentityConfig } from "./identity.ts";

const MAP: IdentityConfig = { people: [{ person: "Dana", canonical: "dana@studio.example", emails: ["dana@notebooks.example"], team: "eng" }] };

describe("identity precedence (mdm.md §4)", () => {
  test("the fleet's user_email wins over everything, and the tool login becomes its alias", () => {
    const r = resolveIdentity("me@cursor.test", { fleetEmail: "dana@corp.example", fleetSource: "managed", accountEmail: "dana@acme.example", map: MAP });
    expect(r).toEqual({ email: "dana@corp.example", source: "managed", alias: "me@cursor.test" });
    expect(resolveIdentity("me@cursor.test", { fleetEmail: "dana@corp.example", fleetSource: "env" }).source).toBe("env");
  });
  test("an identity map alias beats the signed-in account", () => {
    const r = resolveIdentity("dana@notebooks.example", { accountEmail: "dana@acme.example", map: MAP });
    expect(r).toEqual({ email: "dana@studio.example", source: "identity_map", alias: "dana@notebooks.example" });
    // the canonical itself counts as mapped, and produces no alias
    expect(resolveIdentity("Dana@Studio.Example", { accountEmail: "dana@acme.example", map: MAP })).toEqual({ email: "dana@studio.example", source: "identity_map", alias: null });
  });
  test("the signed-in account beats the tool login; the tool login is remembered as an alias", () => {
    expect(resolveIdentity("dana@notebooks.example", { accountEmail: "dana@acme.example" })).toEqual({ email: "dana@acme.example", source: "account", alias: "dana@notebooks.example" });
    // the same address in a different case is the same person, not an alias
    expect(resolveIdentity("Dana@Acme.example", { accountEmail: "dana@acme.example" })).toEqual({ email: "dana@acme.example", source: "account", alias: null });
    // no tool login at all still lands on the account
    expect(resolveIdentity(null, { accountEmail: "dana@acme.example" })).toEqual({ email: "dana@acme.example", source: "account", alias: null });
    // the account is canonicalized through the map too
    expect(resolveIdentity(null, { accountEmail: "dana@notebooks.example", map: MAP }).email).toBe("dana@studio.example");
  });
  test("with nothing configured the tool login stands, and no login is 'none'", () => {
    expect(resolveIdentity("me@cursor.test", {})).toEqual({ email: "me@cursor.test", source: "tool", alias: null });
    expect(resolveIdentity("  ", {})).toEqual({ email: null, source: "none", alias: null });
    expect(describeIdentitySource("none")).toContain("no login");
  });
  test("identityRules reads which layer user_email came from", () => {
    const managed = effectiveConfig({ METERMARK_USER_EMAIL: "env@example.test" }, { user_email: "file@example.test" }, { values: { user_email: "fleet@example.test" }, files: ["/x"] });
    expect(identityRules(managed, null)).toEqual({ fleetEmail: "fleet@example.test", fleetSource: "managed", map: null });
    const env = effectiveConfig({ METERMARK_USER_EMAIL: "env@example.test" }, { user_email: "file@example.test" }, { values: {}, files: [] });
    expect(identityRules(env, null)).toEqual({ fleetEmail: "env@example.test", fleetSource: "env", map: null });
    const file = effectiveConfig({}, { user_email: "file@example.test" }, { values: {}, files: [] });
    expect(identityRules(file, MAP)).toEqual({ accountEmail: "file@example.test", map: MAP });
    expect(identityRules(effectiveConfig({}, {}, { values: {}, files: [] }), null)).toEqual({ accountEmail: null, map: null });
  });
});

describe("identity maps on a machine", () => {
  test("managed identity_map, then ~/.metermark/identity.json, then the checkout's config/", () => {
    const dir = mkdtempSync(join(tmpdir(), "metermark-idmap-"));
    try {
      writeFileSync(join(dir, "identity.json"), JSON.stringify({ people: [{ person: "Home", canonical: "home@example.test", emails: ["h@example.test"] }] }));
      const cfg = effectiveConfig({}, {}, { values: { identity_map: { people: [{ person: "Fleet", canonical: "fleet@example.test", emails: ["h@example.test"] }] } }, files: ["/x"] });
      const merged = loadIdentityMap(join(dir, "no-checkout"), cfg, dir);
      expect(merged?.people.map((p) => p.person)).toEqual(["Fleet", "Home"]);
      // the first listing wins for a shared alias
      expect(resolveIdentity("h@example.test", { map: merged }).email).toBe("fleet@example.test");
      expect(loadIdentityMap(join(dir, "no-checkout"), undefined, join(dir, "nothing"))).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("aliases heal existing rows", () => {
  test("one UPDATE per alias moves the rows and bumps imported_at so they sync again", () => {
    const db = openDb(":memory:");
    const row = (id: string, email: string, source: "claude-code-local" | "codex-local" = "codex-local") => ({ ...emptyRecord(id, source), user_email: email, imported_at: "2026-01-01T00:00:00.000Z" });
    upsertSession(db, row("a", "dana@notebooks.example"));
    upsertSession(db, row("b", "Dana@Notebooks.example"));
    upsertSession(db, row("c", "dana@studio.example", "claude-code-local"));
    upsertSession(db, row("d", "someone@else.test"));
    db.query("UPDATE sessions SET synced_stamp = imported_at").run(); // everything already synced
    recordAlias(db, { alias: "dana@notebooks.example", source: "codex-local", canonical: "dana@acme.example", resolved_by: "account" });
    recordAlias(db, { alias: "dana@notebooks.example", source: "cursor-local", canonical: "dana@acme.example", resolved_by: "account" });
    recordAlias(db, { alias: "dana@studio.example", source: "claude-code-local", canonical: "dana@acme.example", resolved_by: "account" });
    const moves = healAttribution(db, "2026-09-11T00:00:00.000Z");
    expect(moves).toEqual([
      { alias: "dana@notebooks.example", canonical: "dana@acme.example", sessions: 2 },
      { alias: "dana@studio.example", canonical: "dana@acme.example", sessions: 1 },
    ]);
    const emails = db.query("SELECT session_id, user_email, imported_at FROM sessions ORDER BY session_id").all() as { session_id: string; user_email: string; imported_at: string }[];
    expect(emails.map((e) => e.user_email)).toEqual(["dana@acme.example", "dana@acme.example", "dana@acme.example", "someone@else.test"]);
    expect(emails.filter((e) => e.session_id !== "d").every((e) => e.imported_at === "2026-09-11T00:00:00.000Z")).toBe(true);
    expect(emails.find((e) => e.session_id === "d")!.imported_at).toBe("2026-01-01T00:00:00.000Z");
    // due for sync: the three that moved
    const due = db.query("SELECT COUNT(*) n FROM sessions WHERE synced_stamp IS NULL OR synced_stamp != MAX(imported_at, COALESCE(classified_at, ''))").get() as { n: number };
    expect(due.n).toBe(3);
    // idempotent: nothing left to move
    expect(healAttribution(db)).toEqual([]);
    // a later resolution replaces the earlier one for the same (alias, tool)
    recordAlias(db, { alias: "dana@notebooks.example", source: "codex-local", canonical: "other@acme.example", resolved_by: "managed" });
    expect(listAliases(db).find((a) => a.source === "codex-local")).toMatchObject({ canonical: "other@acme.example", resolved_by: "managed" });
    db.close();
  });
});
