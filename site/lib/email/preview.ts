/**
 * Where the email preview tools are open: `/dev/emails` (the gallery), `/dev/emails/<kind>` (one
 * rendering) and `POST /dev/emails/send` (the gallery to your own inbox). Local dev and preview
 * deployments always; production only when EMAIL_PREVIEW=1. Lives outside the route files because
 * Next only lets a route module export its handlers.
 */
type Env = Record<string, string | undefined>;

export function previewEnabled(env: Env = process.env): boolean {
  if (env.EMAIL_PREVIEW === "1") return true;
  return env.VERCEL_ENV !== "production";
}

/** Resend's default limit is a few requests a second; spacing sends keeps a full gallery under it. */
export const PREVIEW_SEND_SPACING_MS = 600;

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
