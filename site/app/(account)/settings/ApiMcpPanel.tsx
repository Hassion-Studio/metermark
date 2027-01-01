import { headers } from "next/headers";
import { MCP_TOOLS } from "@/lib/mcp/server";

/**
 * How to query this org from outside the dashboard: the read API and the MCP server, with the
 * deployment's own base URL filled in. Server component; nothing here is per-user except the
 * host it was served from.
 */
export async function ApiMcpPanel() {
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? "localhost:3000";
  const proto = h.get("x-forwarded-proto") ?? (/^(localhost|127\.)/.test(host) ? "http" : "https");
  const base = `${proto}://${host}`;
  const curl = `curl -H "Authorization: Bearer mm_…" \\\n  "${base}/api/v1/overview?period=30d"`;
  const claude = `claude mcp add --transport http metermark ${base}/api/mcp \\\n  --header "Authorization: Bearer mm_…"`;
  const cursor = `{ "mcpServers": { "metermark": {\n  "url": "${base}/api/mcp",\n  "headers": { "Authorization": "Bearer mm_…" } } } }`;

  return (
    <section className="mm-card c12" aria-label="API and MCP">
      <header className="mm-card-head">
        <div>
          <h3>API &amp; MCP</h3>
          <p>Everything the dashboard computes, one request away. Read-only, scoped to this organization, labels and numbers only. Authenticate with an API key from the panel above.</p>
        </div>
      </header>
      <div className="mm-integrate">
        <div>
          <h4>REST</h4>
          <pre className="mm-code mm-snippet">{curl}</pre>
          <p className="muted small">
            Routes under <code>/api/v1</code>: <code>overview</code>, <code>people</code>, <code>people/&lt;email&gt;</code>, <code>sessions</code>, <code>sessions/&lt;id&gt;</code>, <code>benchmarks</code>, <code>query?q=…</code>, <code>taxonomy</code>.
            Periods: <code>period=7d|30d|90d</code> or <code>from=YYYY-MM-DD&amp;to=YYYY-MM-DD</code>.
          </p>
        </div>
        <div>
          <h4>MCP</h4>
          <pre className="mm-code mm-snippet">{claude}</pre>
          <pre className="mm-code mm-snippet">{cursor}</pre>
          <p className="muted small">Streamable HTTP at <code>{base}/api/mcp</code>. Tools: {MCP_TOOLS.join(", ")}.</p>
        </div>
      </div>
      <footer className="mm-card-foot">
        <span>Same code as the dashboard, same answers. There is no prompt content to return.</span>
        <a className="num" href="/docs/api-and-mcp">Full reference: /docs/api-and-mcp</a>
      </footer>
    </section>
  );
}
