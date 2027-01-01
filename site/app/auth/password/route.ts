/** POST /auth/password { current, password } — change your own password. Every other session ends; this one continues. */
import { AccountError, changePassword } from "@/lib/auth/accounts";
import { attemptAllowed, readForm, sameOrigin, seeOther, startSession } from "@/lib/auth/forms";
import { getViewer } from "@/lib/auth/viewer";

export const runtime = "nodejs";

export async function POST(req: Request): Promise<Response> {
  if (!sameOrigin(req)) return seeOther("/settings?password=origin#password");
  const viewer = await getViewer();
  if (!viewer) return seeOther("/auth/login?returnTo=%2Fsettings");
  const form = await readForm(req);
  if (!(await attemptAllowed(req, viewer.user.email))) return seeOther("/settings?password=too_many#password");
  try {
    return await startSession(seeOther("/settings?password=changed#password"), await changePassword(viewer.user.id, form.current, form.password));
  } catch (err) {
    if (err instanceof AccountError) return seeOther(`/settings?password=${err.code}#password`);
    throw err;
  }
}
