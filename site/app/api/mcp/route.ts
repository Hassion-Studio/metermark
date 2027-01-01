/**
 * POST /api/mcp — the MCP server over streamable HTTP, stateless: every request authenticates (an API
 * key, or the dashboard session), builds a server scoped to that org, handles the one JSON-RPC message,
 * and answers JSON. No session ids, no server-side state.
 *
 *   claude mcp add --transport http metermark <this server>/api/mcp --header "Authorization: Bearer mm_…"
 *
 * GET and DELETE answer 405. The spec lets a client open GET as an event stream for server-initiated
 * messages; a stateless server has none, and an accepted stream that closes at once makes clients
 * reconnect in a loop.
 */
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { authenticate, type Principal } from "@/lib/auth/request";
import { deferWork, errorResponse } from "@/lib/http";
import { requestIdFrom } from "@/lib/audit";
import { buildMcpServer } from "@/lib/mcp/server";
import { reportError } from "@/lib/ops/errors";

export const runtime = "nodejs";
export const maxDuration = 300;

export async function POST(req: Request): Promise<Response> {
  let principal: Principal;
  try {
    principal = await authenticate(req);
  } catch (err) {
    const res = errorResponse(err);
    if (res.status >= 500) deferWork(reportError("api.mcp", err, { status: res.status, method: req.method }));
    if (res.status === 401) res.headers.set("www-authenticate", 'Bearer realm="metermark"');
    return res;
  }
  const server = buildMcpServer(principal, { requestId: requestIdFrom(req.headers) });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    deferWork(() => server.close());
  }
}

function notAllowed(): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }, { status: 405, headers: { allow: "POST" } });
}

export { notAllowed as GET, notAllowed as DELETE };
