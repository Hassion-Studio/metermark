/** POST /auth/session { email, password, returnTo } — the sign-in form. */
import { AccountError, signInWithPassword } from "@/lib/auth/accounts";
import { safeReturnTo } from "@/lib/auth/dev-login";
import { attemptAllowed, readForm, sameOrigin, seeOther, startSession } from "@/lib/auth/forms";
import { authSecret } from "@/lib/auth/session";

export const runtime = "nodejs";

export async function POST(req: Request): Promise<Response> {
  const form = await readForm(req);
  const returnTo = safeReturnTo(form.returnTo);
  const back = (error: string) => seeOther(`/auth/login?error=${error}&returnTo=${encodeURIComponent(returnTo)}`);
  if (!sameOrigin(req)) return back("origin");
  if (!authSecret()) return seeOther("/auth/login");
  if (!(await attemptAllowed(req, form.email))) return back("too_many");
  try {
    return await startSession(seeOther(returnTo), await signInWithPassword(form.email, form.password));
  } catch (err) {
    if (err instanceof AccountError) return back("credentials");
    throw err;
  }
}
