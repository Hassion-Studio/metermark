import { readFileSync } from "node:fs";
import path from "node:path";
import { Marked, type Renderer, type Tokens } from "marked";

/**
 * The published documentation: markdown under site/content/docs, rendered at build time (the docs
 * routes are statically generated, so this only ever runs during `next build` or `next dev`).
 * Order here is the sidebar order.
 */
export interface DocEntry {
  slug: string;
  /** The sidebar and index name. The H1 is the markdown's own. */
  title: string;
  summary: string;
  group: "Get the agent on machines" | "Integrate";
  /**
   * The <title> (≤60, used as is: no site suffix) and meta description (≤155) when search wording
   * differs from the sidebar name. Without it the page is titled "<title> · Docs — Metermark"
   * and described by `summary`.
   */
  seo?: { title: string; description: string };
}

export const DOCS: DocEntry[] = [
  { slug: "deploy", title: "Getting the agent onto machines", summary: "Self-install, fleet deployment or vendor pollers, and the design commitments IT teams can plan against.", group: "Get the agent on machines" },
  {
    slug: "self-install", title: "Self-install", summary: "One command on macOS, Linux or Windows; what setup does, what gets classified, every command.", group: "Get the agent on machines",
    seo: { title: "Install the Metermark agent on macOS, Linux, Windows · Docs", description: "Install the Metermark agent with one command on macOS, Linux or Windows: what setup does, what gets classified, and every command." },
  },
  {
    slug: "mdm", title: "Fleet deployment (Jamf, Kandji, Mosyle, Intune)", summary: "Signed package, managed configuration, enrollment keys, verification, updates, removal.", group: "Get the agent on machines",
    seo: { title: "Deploy Metermark with Jamf, Kandji, Mosyle or Intune · Docs", description: "Roll out the Metermark agent with Jamf, Kandji, Mosyle or Intune: signed package, managed configuration, enrollment keys, verification, updates, removal." },
  },
  { slug: "agent-config", title: "Agent configuration reference", summary: "Every setting, its precedence, the files the agent owns, exit codes.", group: "Get the agent on machines" },
  { slug: "security-review", title: "Security review", summary: "What leaves a machine, what never does, privileges, identity, supply chain. Written for security teams.", group: "Get the agent on machines" },
  {
    slug: "api-and-mcp", title: "API and MCP", summary: "Authentication, who sees what, every read endpoint, the MCP server and its tools.", group: "Integrate",
    seo: { title: "Metermark API and MCP server for AI usage data · Docs", description: "Read your team's AI usage data from Metermark: API authentication, who sees what, every read endpoint, and the MCP server and its tools." },
  },
];

/** The <title> as the browser shows it, and the meta description, for one docs page. */
export function docSeo(d: Pick<DocEntry, "title" | "summary" | "seo">): { title: string; description: string } {
  return d.seo ?? { title: `${d.title} · Docs — Metermark`, description: d.summary };
}

export interface Heading { depth: number; id: string; text: string }
export interface RenderedDoc extends DocEntry { html: string; headings: Heading[] }

export const slugify = (s: string): string =>
  s.toLowerCase().replace(/[`*_]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

const CONTENT_DIR = path.join(process.cwd(), "content", "docs");

export function docSource(slug: string): string {
  if (!DOCS.some((d) => d.slug === slug)) throw new Error(`unknown doc: ${slug}`);
  return readFileSync(path.join(CONTENT_DIR, `${slug}.md`), "utf8");
}

/** Render markdown to HTML with stable heading ids (for the on-page outline) and GFM tables. Pure apart from the input. */
export function renderMarkdown(md: string): { html: string; headings: Heading[]; title: string | null } {
  const headings: Heading[] = [];
  let title: string | null = null;
  const seen = new Map<string, number>();
  const m = new Marked({ gfm: true });
  m.use({
    renderer: {
      heading(this: Renderer, { tokens, depth }: Tokens.Heading): string {
        const text: string = this.parser.parseInline(tokens);
        const plain = text.replace(/<[^>]+>/g, "");
        if (depth === 1 && title === null) { title = plain; return `<h1>${text}</h1>\n`; }
        let id = slugify(plain) || "section";
        const n = seen.get(id) ?? 0; seen.set(id, n + 1); if (n) id = `${id}-${n + 1}`;
        if (depth <= 3) headings.push({ depth, id, text: plain });
        return `<h${depth} id="${id}"><a class="anchor" href="#${id}" aria-hidden="true">#</a>${text}</h${depth}>\n`;
      },
      table(this: Renderer, { header, rows }: Tokens.Table): string {
        const cell = (c: Tokens.TableCell, tag: "th" | "td") => `<${tag}${c.align ? ` style="text-align:${c.align}"` : ""}>${this.parser.parseInline(c.tokens)}</${tag}>`;
        const head = `<thead><tr>${header.map((c) => cell(c, "th")).join("")}</tr></thead>`;
        const body = `<tbody>${rows.map((r) => `<tr>${r.map((c) => cell(c, "td")).join("")}</tr>`).join("")}</tbody>`;
        return `<div class="docs-table"><table>${head}${body}</table></div>\n`;
      },
    },
  });
  const html = m.parse(md, { async: false }) as string;
  return { html, headings, title };
}

export function renderDoc(slug: string): RenderedDoc {
  const entry = DOCS.find((d) => d.slug === slug)!;
  const { html, headings } = renderMarkdown(docSource(slug));
  return { ...entry, html, headings };
}
