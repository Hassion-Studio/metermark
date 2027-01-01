import type { Metadata } from "next";
import { DocsShell } from "@/components/docs/DocsShell";
import { DOCS } from "@/lib/docs";
import { docsMetadata } from "@/lib/docs/metadata";

export const metadata: Metadata = docsMetadata(null);

export default function DocsIndex() {
  const groups = [...new Set(DOCS.map((d) => d.group))];
  return (
    <DocsShell>
      <h1>Documentation</h1>
      <p className="docs-status">Written for the people who roll Metermark out and the people who review it. Each page says what exists today and what is still being built.</p>
      {groups.map((g) => (
        <section key={g}>
          <h2>{g}</h2>
          <div className="docs-index">
            {DOCS.filter((d) => d.group === g).map((d) => (
              <a key={d.slug} href={`/docs/${d.slug}`}><strong>{d.title}</strong><span>{d.summary}</span></a>
            ))}
          </div>
        </section>
      ))}
    </DocsShell>
  );
}
