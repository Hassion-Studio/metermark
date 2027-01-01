import type { Metadata } from "next";
import { docSeo, type DocEntry } from "./index";

/** Next metadata for a docs page. The title is absolute, so the layout's template does not apply twice. */
export function docsMetadata(d: Pick<DocEntry, "title" | "summary" | "seo"> | null): Metadata {
  const { title, description } = d ? docSeo(d) : { title: "Documentation — Metermark", description: "How the Metermark agent reaches machines, what it sends, and how to read your data back through the API and MCP." };
  return { title: { absolute: title }, description };
}
