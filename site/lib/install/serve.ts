/** The installer scripts with this server's address filled in. */
import { readFileSync } from "node:fs";
import path from "node:path";
import { appBaseUrl } from "@/lib/urls";

const PLACEHOLDER = "__METERMARK_SITE__";
const DIR = path.join(process.cwd(), "lib", "install");
const SCRIPTS = {
  "install.sh": readFileSync(path.join(DIR, "install.sh"), "utf8"),
  "install.ps1": readFileSync(path.join(DIR, "install.ps1"), "utf8"),
};

/** The address ends up inside a script someone pipes to a shell, so nothing but a plain origin is accepted. */
const ORIGIN = /^https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?$|^https?:\/\/\[[0-9a-fA-F:]+\](?::\d{1,5})?$/;

export function serveInstaller(req: Request, script: keyof typeof SCRIPTS): Response {
  const site = appBaseUrl(req);
  if (!ORIGIN.test(site)) return new Response("Set APP_BASE_URL on the server to its public address.\n", { status: 500, headers: { "content-type": "text/plain; charset=utf-8" } });
  return new Response(SCRIPTS[script].replaceAll(PLACEHOLDER, site), {
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
}
