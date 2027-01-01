/** /setup — the first account on a new install: its owner and the organization's name. Closed once anyone has a password. */
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AuthCard, Field, MissingSecret, NewPassword } from "@/components/auth/AuthCard";
import { needsSetup, setupTokenRequired } from "@/lib/auth/accounts";
import { authSecret } from "@/lib/auth/session";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Set up Metermark", robots: { index: false, follow: false } };

export default async function SetupPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  if (!authSecret()) return <MissingSecret />;
  if (!(await needsSetup())) redirect("/auth/login");
  const { error } = await searchParams;
  return (
    <AuthCard title="Set up Metermark" error={error}>
      <p>Create the first account. It owns the organization and can invite everyone else; nobody can sign up without an invitation.</p>
      <form method="post" action="/auth/setup" className="mm-auth-form">
        <Field label="Organization" name="organization" required minLength={2} maxLength={80} placeholder="Acme" autoComplete="organization" />
        <Field label="Your name" name="name" maxLength={120} autoComplete="name" />
        <Field label="Email" name="email" type="email" required maxLength={320} autoComplete="username" hint="Use the address your commits and AI tools use, so your sessions match your account." />
        <NewPassword />
        {setupTokenRequired() ? <Field label="Setup token" name="setupToken" type="password" required autoComplete="off" hint="The SETUP_TOKEN set on the server." /> : null}
        <button type="submit" className="mm-btn mm-btn-primary">Create the account</button>
      </form>
    </AuthCard>
  );
}
