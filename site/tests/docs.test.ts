import { describe, expect, test } from "bun:test";
import { DOCS, docSeo, docSource, renderDoc, renderMarkdown, slugify } from "@/lib/docs";
import { docsMetadata } from "@/lib/docs/metadata";

describe("docs", () => {
  test("every registered page exists and has one H1", () => {
    for (const d of DOCS) {
      const src = docSource(d.slug);
      expect(src.split("\n").filter((l) => l.startsWith("# ")).length).toBe(1);
    }
  });
  test("headings get stable ids, tables are wrapped, relative .md links are gone", () => {
    const { html, headings, title } = renderMarkdown("# T\n\n## First step\n\ntext\n\n## First step\n\n| a | b |\n|---|---|\n| 1 | 2 |\n");
    expect(title).toBe("T");
    expect(headings.map((h) => h.id)).toEqual(["first-step", "first-step-2"]);
    expect(html).toContain('<div class="docs-table"><table>');
    for (const d of DOCS) expect(renderDoc(d.slug).html).not.toMatch(/href="(?!https:)[^"]*\.md[#"]/);
  });
  test("titles stay ≤60 where set, descriptions ≤155", () => {
    for (const d of DOCS) {
      const seo = docSeo(d);
      if (d.seo) expect(seo.title.length).toBeLessThanOrEqual(60);
      expect(seo.description.length).toBeLessThanOrEqual(155);
      expect(docsMetadata(d)).toEqual({ title: { absolute: seo.title }, description: seo.description });
    }
  });
  test("slugify", () => {
    expect(slugify("4. Who the sessions belong to")).toBe("4-who-the-sessions-belong-to");
    expect(slugify("`metermark status` output")).toBe("metermark-status-output");
  });
});
