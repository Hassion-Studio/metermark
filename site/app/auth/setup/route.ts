/** POST /auth/setup { organization, name, email, password, setupToken? } — the first account on this install (lib/auth/accounts.ts). */
import { AccountError, createFirstAccount } from "@/lib/auth/accounts";
import { attemptAllowed, readForm, sameOrigin, seeOther, startSession } from "@/lib/auth/forms";
import { authSecret } from "@/lib/auth/session";

export const runtime = "nodejs";

export async function POST(req: Request): Promise<Response> {
  const form = await readForm(req);
  const back = (error: string) => seeOther(`/setup?error=${error}`);
  if (!sameOrigin(req)) return back("origin");
  if (!authSecret()) return seeOther("/setup");
  if (!(await attemptAllowed(req))) return back("too_many");
  try {
    return await startSession(seeOther("/dashboard"), await createFirstAccount(form as Parameters<typeof createFirstAccount>[0]));
  } catch (err) {
    if (err instanceof AccountError) return err.code === "closed" ? seeOther("/auth/login?error=closed") : back(err.code);
    throw err;
  }
}
