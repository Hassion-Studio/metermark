import { Nav } from "@/components/Nav";
import { Footer } from "@/components/Footer";
import { DOCS, type Heading } from "@/lib/docs";
import "./docs.css";

/** The docs section: nav and footer around a sidebar of pages, the article, and its outline. */
export function DocsShell({ current, headings, children }: { current?: string; headings?: Heading[]; children: React.ReactNode }) {
  const groups = [...new Set(DOCS.map((d) => d.group))];
  return (
    <>
      <Nav />
      <main id="main-content" className="docs">
        <div className="wrap docs-grid">
          <nav className="docs-side" aria-label="Documentation">
            <a className="docs-side-title" href="/docs">Docs</a>
            {groups.map((g) => (
              <div key={g} className="docs-group">
                <div className="docs-group-name t-caption muted">{g}</div>
                {DOCS.filter((d) => d.group === g).map((d) => (
                  <a key={d.slug} href={`/docs/${d.slug}`} className={d.slug === current ? "active" : ""} aria-current={d.slug === current ? "page" : undefined}>{d.title}</a>
                ))}
              </div>
            ))}
          </nav>
          <article className="docs-body">{children}</article>
          {headings && headings.length > 1 ? (
            <aside className="docs-outline" aria-label="On this page">
              <div className="t-caption muted">On this page</div>
              {headings.filter((h) => h.depth === 2).map((h) => <a key={h.id} href={`#${h.id}`}>{h.text}</a>)}
            </aside>
          ) : <div />}
        </div>
      </main>
      <Footer />
    </>
  );
}
