/** The shared layout (lib/email/layout.ts), the catalog (every email renders), and the formatting words. No database. */
import { afterAll, describe, expect, test } from "bun:test";
import { CATALOG } from "@/lib/email/catalog";
import { dateRange, delta, firstName, hours, isoWeek, money, plural } from "@/lib/email/format";
import { markUrl, renderEmail, safeHref, type EmailDoc } from "@/lib/email/layout";
import { lastCompleteWeek, weekEnding } from "@/lib/recap/compute";

const savedBase = process.env.APP_BASE_URL;
process.env.APP_BASE_URL = "https://metermark.test";
afterAll(() => { if (savedBase === undefined) delete process.env.APP_BASE_URL; else process.env.APP_BASE_URL = savedBase; });

const doc = (over: Partial<EmailDoc> = {}): EmailDoc => ({
  kind: "test.kind", category: "transactional", to: "p@example.test", subject: "Hello <you> & co", preheader: "Pre <header>",
  heading: "A <b>heading</b> & more", lead: ["Lead with ", { text: "a link", href: "https://metermark.test/x" }, " and ", { text: "bold", bold: true }],
  blocks: [
    { type: "stats", items: [{ value: "12", label: "sessions", delta: { text: "+5% vs last week", tone: "up" } }] },
    { type: "bars", rows: [{ label: "Build <features>", value: "$1", share: 0.5 }] },
    { type: "callout", title: "Try", parts: ["Do the thing"] },
    { type: "button", label: "Open", href: "https://metermark.test/dashboard" },
  ],
  footer: { reason: "Because <reasons>." },
  ...over,
});

describe("renderEmail", () => {
  test("escapes every string from the outside in the HTML, and the text twin keeps it raw", () => {
    const m = renderEmail(doc());
    expect(m.html).toContain("A &lt;b&gt;heading&lt;/b&gt; &amp; more");
    expect(m.html).not.toContain("<b>heading</b>");
    expect(m.html).toContain("Build &lt;features&gt;");
    expect(m.html).toContain("Because &lt;reasons&gt;.");
    expect(m.html).toContain("Pre &lt;header&gt;");
    expect(m.text).toContain("A <b>heading</b> & more");
    expect(m.text).toContain("Build <features>: $1 (50%)");
    expect(m.text).not.toMatch(/<td|<table/);
    expect(m.subject).toBe("Hello <you> & co");
  });

  test("carries the mark, the preheader, the raw button link in the footer, and tabular figures", () => {
    const m = renderEmail(doc());
    expect(m.html).toContain(`src="${markUrl()}"`);
    expect(m.html).toContain('href="https://metermark.test/dashboard"');
    expect(m.html).toContain("If the button does not work, paste this link into your browser");
    expect(m.html).toContain("tabular-nums");
    expect(m.text).toContain("Open: https://metermark.test/dashboard");
    expect(m.tags).toEqual([{ name: "kind", value: "test_kind" }]);
  });

  test("only absolute http(s) and mailto links survive; anything else renders as text", () => {
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("/relative")).toBeNull();
    expect(safeHref(" https://metermark.test ")).toBe("https://metermark.test");
    expect(safeHref("mailto:hi@example.com")).toBe("mailto:hi@example.com");
    const m = renderEmail(doc({ lead: [{ text: "x", href: "javascript:alert(1)" }], blocks: [{ type: "button", label: "Go", href: "javascript:evil()" }] }));
    expect(m.html).not.toContain("javascript:");
    expect(m.html).toContain('href="https://metermark.test"');
  });

  test("List-Unsubscribe headers appear only when the doc carries an unsubscribe link", () => {
    const plain = renderEmail(doc());
    expect(plain.headers).toBeUndefined();
    const optional = renderEmail(doc({ category: "recap", footer: { reason: "r", unsubscribeUrl: "https://metermark.test/email/unsubscribe?u=1&c=recap&t=x", preferencesUrl: "https://metermark.test/email/preferences?u=1&t=x", unsubscribeLabel: "Unsubscribe from recaps" } }));
    expect(optional.headers).toEqual({ "List-Unsubscribe": "<https://metermark.test/email/unsubscribe?u=1&c=recap&t=x>", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
    expect(optional.html).toContain("Unsubscribe from recaps");
    expect(optional.html).toContain("Email preferences");
    expect(optional.text).toContain("Unsubscribe from recaps: https://metermark.test/email/unsubscribe?u=1&c=recap&t=x");
  });

  test("habit rows show one bar when there is nothing to compare against", () => {
    const one = renderEmail(doc({ blocks: [{ type: "habits", legend: { you: "You", top: "Top" }, rows: [{ name: "Used tests", description: "d", you: 0.5, top: null }] }] }));
    expect(one.html).not.toContain("Top</td>");
    expect(one.text).toContain("Used tests: 50% — d");
    const two = renderEmail(doc({ blocks: [{ type: "habits", legend: { you: "You", top: "Top" }, rows: [{ name: "Used tests", description: "d", you: 0.5, top: 0.8 }] }] }));
    expect(two.text).toContain("Used tests: 50% · 80% — d");
  });
});

describe("the catalog", () => {
  test("every email renders with its sample, has a subject, a text twin, the mark, and only absolute links", () => {
    const kinds = new Set<string>();
    for (const e of CATALOG) {
      const d = e.sample();
      const m = renderEmail(d);
      expect(kinds.has(e.kind)).toBe(false);
      kinds.add(e.kind);
      expect(e.kind.startsWith(d.kind)).toBe(true);
      expect(d.category).toBe(e.category);
      expect(m.subject.length).toBeGreaterThan(8);
      expect(m.subject.length).toBeLessThan(120);
      expect(d.preheader.length).toBeGreaterThan(20);
      expect(m.html).toContain(markUrl());
      expect(m.text.length).toBeGreaterThan(80);
      expect(m.text).not.toMatch(/<[a-z]+[ >]/i);
      for (const href of m.html!.matchAll(/href="([^"]+)"/g)) expect(href[1]).toMatch(/^(https:\/\/|mailto:)/);
      if (e.category === "transactional") {
        expect(m.headers).toBeUndefined();
      } else {
        expect(m.headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
        expect(d.footer.preferencesUrl).toBeTruthy();
      }
      expect(m.html!.length).toBeLessThan(102_400); // Gmail clips at 102 KB
    }
  });

  test("the voice never ranks by spend", () => {
    for (const e of CATALOG) {
      const m = renderEmail(e.sample());
      expect(m.text.toLowerCase()).not.toContain("top spender");
      expect(m.text.toLowerCase()).not.toContain("heaviest user");
    }
  });
});

describe("format", () => {
  test("money, hours, plural, names", () => {
    expect(money(0)).toBe("$0");
    expect(money(0.5)).toBe("$0.50");
    expect(money(12.345)).toBe("$12.35");
    expect(money(1234)).toBe("$1,234");
    expect(money(12_345)).toBe("$12.3k");
    expect(money(123_456)).toBe("$123k");
    expect(hours(30 * 60_000)).toBe("30 min");
    expect(hours(5.4 * 3_600_000)).toBe("5.4 h");
    expect(plural(1, "session")).toBe("1 session");
    expect(plural(2, "person", "people")).toBe("2 people");
    expect(firstName("Maya Chen", "m@x.io")).toBe("Maya");
    expect(firstName(null, "alex.rivera@x.io")).toBe("Alex");
  });

  test("delta words and tones", () => {
    expect(delta(110, 100)).toEqual({ text: "+10% vs last week", tone: "up" });
    expect(delta(90, 100, { invert: true })).toEqual({ text: "−10% vs last week", tone: "up" });
    expect(delta(100, 100)).toEqual({ text: "no change", tone: "flat" });
    expect(delta(5, 0)).toEqual({ text: "new", tone: "flat" });
    expect(delta(0, 0)).toBeUndefined();
  });

  test("weeks are Monday to Sunday in UTC and the key is the ISO week", () => {
    expect(isoWeek(new Date("2026-09-13T23:59:59Z"))).toBe("2026-W37");
    expect(dateRange(new Date("2026-09-07T00:00:00Z"), new Date("2026-09-13T00:00:00Z"))).toBe("Sep 7–13");
    expect(dateRange(new Date("2026-09-28T00:00:00Z"), new Date("2026-10-04T00:00:00Z"))).toBe("Sep 28 – Oct 4");
    const w = weekEnding(new Date("2026-09-13T15:00:00Z"));
    expect(w.from.toISOString()).toBe("2026-09-07T00:00:00.000Z");
    expect(w.to.toISOString()).toBe("2026-09-13T23:59:59.999Z");
    expect(w.prevFrom.toISOString()).toBe("2026-08-31T00:00:00.000Z");
    for (const day of ["2026-09-14T13:00:00Z", "2026-09-16T09:00:00Z", "2026-09-20T23:00:00Z"]) {
      const lw = lastCompleteWeek(new Date(day));
      expect(lw.key).toBe("2026-W37");
      expect(lw.label).toBe("Sep 7–13");
    }
    expect(lastCompleteWeek(new Date("2026-09-21T13:00:00Z")).label).toBe("Sep 14–20");
  });
});
