import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // @metermark/core ships TypeScript source from the workspace; pg is a native-ish CJS driver.
  transpilePackages: ["@metermark/core"],
  serverExternalPackages: ["pg"],
  poweredByHeader: false,
  // next dev otherwise writes AGENTS.md / CLAUDE.md into this workspace on every run.
  agentRules: false,
  // Belt and braces with the `noindex` metadata in app/demo/layout.tsx and app/dashboard/layout.tsx:
  // the demo runs on synthetic data and changes shape often, and the dashboard is a signed-in org's
  // ledger, so both stay out of the index.
  async headers() {
    const noindex = [{ key: "X-Robots-Tag", value: "noindex, follow" }];
    return [
      { source: "/demo/:path*", headers: noindex },
      { source: "/demo", headers: noindex },
      { source: "/dashboard/:path*", headers: noindex },
      { source: "/dashboard", headers: noindex },
    ];
  },
};

export default nextConfig;
