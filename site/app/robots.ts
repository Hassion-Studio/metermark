import type { MetadataRoute } from "next";

/** A self-hosted install is one team's own ledger: nothing here is for search engines. */
export default function robots(): MetadataRoute.Robots {
  return { rules: [{ userAgent: "*", disallow: "/" }] };
}
