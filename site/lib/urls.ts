/**
 * The public origin of this deployment, for links in emails, invitations and redirects. Order:
 * APP_BASE_URL (set it on every real deployment); the origin of the request being answered; the
 * Vercel deployment URL; localhost.
 */
export function appBaseUrl(req?: Request, env: Record<string, string | undefined> = process.env): string {
  const explicit = env.APP_BASE_URL?.trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  if (req) {
    try {
      return new URL(req.url).origin;
    } catch {
      /* fall through */
    }
  }
  if (env.VERCEL_BRANCH_URL) return `https://${env.VERCEL_BRANCH_URL}`;
  if (env.VERCEL_URL) return `https://${env.VERCEL_URL}`;
  return "http://localhost:3000";
}

/**
 * Whether cookies carry `Secure`. Follows APP_BASE_URL, so a plain-http install on a private network
 * can still sign in; without it, every production build assumes https.
 */
export function secureCookies(env: Record<string, string | undefined> = process.env): boolean {
  const base = env.APP_BASE_URL?.trim();
  if (base) return base.toLowerCase().startsWith("https://");
  return Boolean(env.VERCEL) || env.NODE_ENV === "production";
}
