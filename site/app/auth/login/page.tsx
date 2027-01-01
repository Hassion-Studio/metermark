/**
 * /auth/login — email and password. A new install is sent to /setup first. Outside production the page
 * also lists every seeded user to act as (/auth/dev-login); that half never renders on a deployment.
 */
import type { Metadata } from "next";
import { asc, eq } from "drizzle-orm";
import { redirect } from "next/navigation";
import { AuthCard, Field, MissingSecret } from "@/components/auth/AuthCard";
import { getDb, schema } from "@/db/client";
import { needsSetup } from "@/lib/auth/accounts";
import { devLoginAllowed, safeReturnTo } from "@/lib/auth/dev-login";
import { authSecret } from "@/lib/auth/session";
import { getViewer } from "@/lib/auth/viewer";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Sign in — Metermark", robots: { index: false, follow: false } };

type Search = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

interface Row { email: string; name: string | null; role: string; orgName: string; orgSlug: string; plan: string; kind: string }

async function members(): Promise<Row[]> {
  const db = getDb();
  const rows = await db
    .select({ email: schema.users.email, name: schema.users.name, role: schema.memberships.role, orgName: schema.orgs.name, orgSlug: schema.orgs.slug, plan: schema.orgs.plan, kind: schema.orgs.kind })
    .from(schema.memberships)
    .innerJoin(schema.users, eq(schema.memberships.userId, schema.users.id))
    .innerJoin(schema.orgs, eq(schema.memberships.orgId, schema.orgs.id))
    .orderBy(asc(schema.orgs.name), asc(schema.users.email))
    .limit(200);
  return rows;
}

export default async function LoginPage({ searchParams }: { searchParams: Promise<Search> }) {
  const sp = await searchParams;
  const returnTo = safeReturnTo(one(sp.returnTo));
  const error = one(sp.error);

  if (!authSecret()) return <MissingSecret />;
  const dev = devLoginAllowed();
  const [setup, rows, viewer] = await Promise.all([needsSetup(), dev ? members() : [], getViewer()]);
  if (setup && rows.length === 0) redirect("/setup");
  const byOrg = new Map<string, Row[]>();
  for (const r of rows) byOrg.set(r.orgSlug, [...(byOrg.get(r.orgSlug) ?? []), r]);

  return (
    <AuthCard title="Sign in" error={error} badge={dev ? "development" : undefined}>
      {setup ? (
        <p>No account has a password yet. <a href="/setup">Create the first one</a>, or act as a seeded user below.</p>
      ) : (
        <form method="post" action="/auth/session" className="mm-auth-form">
          <input type="hidden" name="returnTo" value={returnTo} />
          <Field label="Email" name="email" type="email" required autoComplete="username" />
          <Field label="Password" name="password" type="password" required autoComplete="current-password" />
          <button type="submit" className="mm-btn mm-btn-primary">Sign in</button>
        </form>
      )}
      <p>No account? Ask an owner or admin for an invitation. Forgot your password? Whoever runs this server can set a new one.</p>
      {byOrg.size ? (
        <>
          <h2>Or act as a seeded user</h2>
          <div className="mm-login-orgs">
            {[...byOrg.entries()].map(([slug, list]) => (
              <section key={slug} className="mm-login-org" aria-label={list[0].orgName}>
                <h3>{list[0].orgName} <span className="mm-badge">{list[0].plan}</span><span className="muted" style={{ textTransform: "none", letterSpacing: 0 }}>{list[0].kind === "personal" ? "personal" : "company"} · {slug}</span></h3>
                {list.map((r) => (
                  <form key={`${slug}:${r.email}`} method="post" action="/auth/dev-login">
                    <input type="hidden" name="email" value={r.email} />
                    <input type="hidden" name="returnTo" value={returnTo} />
                    <button type="submit" className="mm-login-user" aria-current={viewer?.user.email === r.email ? "true" : undefined}>
                      <span className="mm-avatar" aria-hidden="true">{(r.name?.trim() || r.email)[0].toUpperCase()}</span>
                      <span><b>{r.name?.trim() || r.email}</b><small>{r.email}{viewer?.user.email === r.email ? " · signed in now" : ""}</small></span>
                      <span className="mm-badge role">{r.role}</span>
                    </button>
                  </form>
                ))}
              </section>
            ))}
          </div>
        </>
      ) : null}
    </AuthCard>
  );
}
