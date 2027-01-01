/**
 * GET /install.ps1 — the agent installer as plain text, so `irm <this server>/install.ps1 | iex` needs nothing else.
 * The script is lib/install/install.ps1; this server's own address is written into it, so the agent it
 * installs downloads from, signs in to and syncs with this server.
 */
import { serveInstaller } from "@/lib/install/serve";

export const dynamic = "force-dynamic";

export const GET = (req: Request) => serveInstaller(req, "install.ps1");
