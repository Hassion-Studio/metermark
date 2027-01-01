import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { DocsShell } from "@/components/docs/DocsShell";
import { DOCS, renderDoc } from "@/lib/docs";
import { docsMetadata } from "@/lib/docs/metadata";

// Rendered once at build from site/content/docs; no runtime file access.
export const dynamic = "force-static";
export const dynamicParams = false;

export function generateStaticParams() {
  return DOCS.map((d) => ({ slug: d.slug }));
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const d = DOCS.find((x) => x.slug === slug);
  if (!d) return {};
  return docsMetadata(d);
}

export default async function DocPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (!DOCS.some((d) => d.slug === slug)) notFound();
  const doc = renderDoc(slug);
  return (
    <DocsShell current={slug} headings={doc.headings}>
      <div dangerouslySetInnerHTML={{ __html: doc.html }} />
    </DocsShell>
  );
}
