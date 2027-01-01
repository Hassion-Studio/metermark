/**
 * Org label dimensions on the agent: the rules and the merge order (@metermark/core/dimensions), the
 * classifier schema and prompt they add, the cached org schema a local model classifies against, what a
 * run picks up for a backfill, and that a classification's labels land in (and survive) the store.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyRecord } from "@metermark/core/schema";
import { buildSystemPrompt, classificationSchema, clampClassification, DEFAULT_TAXONOMY } from "@metermark/core/classify";
import { applyRules, mergeLabels, ruleMatches, validateDimensions, type Dimension } from "@metermark/core/dimensions";
import { loadTaxonomy, readOrgTaxonomy, writeOrgTaxonomy } from "./classify/classifier.ts";
import { getSession, listSessions, openDb, saveClassification, upsertSession } from "./db.ts";
import { relabelWhere } from "./pipeline.ts";

const CUSTOMER: Dimension = validateDimensions([{
  key: "customer", name: "Customer", description: "Who the work was for.",
  values: [
    { key: "acme", name: "Acme", description: "Acme work.", rules: [{ field: "repo", op: "glob", value: "acme-*" }] },
    { key: "internal", name: "Internal", description: "Our own platform." },
  ],
}])[0];

describe("rules and merge order", () => {
  test("each op, case-insensitively, on the named field only", () => {
    expect(ruleMatches({ field: "repo", op: "equals", value: "Billing" }, { repo: "billing" })).toBe(true);
    expect(ruleMatches({ field: "branch", op: "prefix", value: "acme/" }, { git_branch: "acme/sso" })).toBe(true);
    expect(ruleMatches({ field: "cwd", op: "contains", value: "/clients/" }, { cwd: "/w/clients/x" })).toBe(true);
    expect(ruleMatches({ field: "remote", op: "glob", value: "github.com/acme/*" }, { git_remote: "github.com/acme/portal" })).toBe(true);
    expect(ruleMatches({ field: "repo", op: "equals", value: "billing" }, { project: "billing" })).toBe(false);
  });
  test("correction > rule > confident description > unassigned", () => {
    const rules = applyRules([CUSTOMER], { repo: "acme-web" });
    expect(mergeLabels([CUSTOMER], { rules, described: { customer: { v: "internal", m: "described", c: 0.9 } } }).customer).toEqual({ v: "acme", m: "rule", c: 1 });
    expect(mergeLabels([CUSTOMER], { rules, previous: { customer: { v: "internal", m: "correction", c: 1 } } }).customer.m).toBe("correction");
    expect(mergeLabels([CUSTOMER], { described: { customer: { v: "internal", m: "described", c: 0.55 } } }).customer).toEqual({ v: null, m: "fallback", c: 0.55 }); // below the bar: unassigned, confidence kept
    expect(mergeLabels([CUSTOMER], { described: { customer: { v: "gone", m: "described", c: 0.9 } } }).customer.v).toBeNull(); // a value no longer in the schema
  });
});

describe("the classifier", () => {
  const tax = { ...DEFAULT_TAXONOMY, version: 4, dimensions: [CUSTOMER] };
  test("the schema asks only for described values and the prompt lists them", () => {
    const s = classificationSchema(tax) as unknown as { required: string[]; properties: { labels: { properties: { customer: { properties: { value: { enum: string[] } } } } } } };
    expect(s.required).toContain("labels");
    expect(s.properties.labels.properties.customer.properties.value.enum).toEqual(["internal", "unassigned"]);
    expect(buildSystemPrompt(tax)).toContain("internal: Our own platform.");
    expect((classificationSchema(DEFAULT_TAXONOMY) as { required: string[] }).required).not.toContain("labels");
  });
  test("clamping applies rules from the record and stamps the version", () => {
    const c = clampClassification({ intent: "fix-bug", labels: { customer: { value: "internal", confidence: 0.9 } } }, tax, "m", 4, { repo: "acme-web" });
    expect(c.labels).toEqual({ customer: { v: "acme", m: "rule", c: 1 } });
    expect(c.taxonomy_version).toBe(4);
    expect(clampClassification({ intent: "x" }, DEFAULT_TAXONOMY, "m", 4).labels).toBeUndefined();
  });
});

describe("the agent", () => {
  test("a cached org schema adds its dimensions and version to the local taxonomy; a bad file is ignored", () => {
    const dir = mkdtempSync(join(tmpdir(), "mm-dims-"));
    const path = join(dir, "org-taxonomy.json");
    expect(loadTaxonomy(dir, path).dimensions).toBeUndefined();
    writeOrgTaxonomy({ version: 7, dimensions: [CUSTOMER] }, path);
    const t = loadTaxonomy(dir, path);
    expect([t.version, t.dimensions?.[0].key, t.intents.length]).toEqual([7, "customer", DEFAULT_TAXONOMY.intents.length]);
    writeFileSync(path, JSON.stringify({ version: 8, dimensions: [{ name: "" }] }));
    expect(readOrgTaxonomy(path)).toBeNull();
    expect(loadTaxonomy(dir, path).dimensions).toBeUndefined();
  });

  test("a run re-labels sessions labelled against an older version inside the backfill window, and nothing without one", () => {
    const db = openDb(":memory:");
    const row = (id: string, started: string, v: number | null, classified = true) => upsertSession(db, { ...emptyRecord(id, "claude-code-local"), source_path: `/t/${id}.jsonl`, human_turns: 3, started_at: started, classified_at: classified ? started : null, taxonomy_version: v });
    row("old-in", "2026-09-20T10:00:00Z", 1); row("new-in", "2026-09-21T10:00:00Z", 2); row("old-out", "2026-07-01T10:00:00Z", 1); row("unlabeled", "2026-09-22T10:00:00Z", null, false);
    const where = relabelWhere({ version: 2, published_at: "2026-09-25T00:00:00Z", backfill_from: "2026-09-01T00:00:00Z", dimensions: 1 })!;
    expect(listSessions(db, where).map((s) => s.session_id)).toEqual(["old-in"]);
    expect(relabelWhere({ version: 2, published_at: null, backfill_from: null, dimensions: 1 })).toBeNull();
    expect(relabelWhere({ version: 2, published_at: null, backfill_from: "2026-09-01T00:00:00Z", dimensions: 0 })).toBeNull();
    db.close();
  });

  test("a classification's labels and version land in the store and survive a re-import", () => {
    const db = openDb(":memory:");
    upsertSession(db, { ...emptyRecord("s1", "claude-code-local"), repo: "acme-web" });
    saveClassification(db, "s1", { ...clampClassification({ intent: "fix-bug" }, { ...DEFAULT_TAXONOMY, version: 3, dimensions: [CUSTOMER] }, "m", 4, { repo: "acme-web" }) });
    expect([getSession(db, "s1")!.labels.customer.v, getSession(db, "s1")!.taxonomy_version]).toEqual(["acme", 3]);
    upsertSession(db, { ...emptyRecord("s1", "claude-code-local"), repo: "acme-web" }, { preserveLabels: true }); // the next import
    expect(getSession(db, "s1")!.labels.customer.v).toBe("acme");
    db.close();
  });
});
