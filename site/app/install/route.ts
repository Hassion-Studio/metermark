/**
 * GET /install — the agent installer as plain text, so `curl -fsSL <this server>/install | sh` needs nothing else.
 * The script is lib/install/install.sh; this server's own address is written into it, so the agent it
 * installs downloads from, signs in to and syncs with this server.
 */
import { serveInstaller } from "@/lib/install/serve";

export const dynamic = "force-dynamic";

export const GET = (req: Request) => serveInstaller(req, "install.sh");
