import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { orgQuota } from "@/lib/auth/account";
import { getViewer } from "@/lib/auth/viewer";
import { AccountShell } from "../AccountShell";
import { ApiKeysPanel, EnrollmentKeysPanel } from "./ApiKeysPanel";
import { ApiMcpPanel } from "./ApiMcpPanel";
import { PasswordPanel } from "./PasswordPanel";
import "@/app/auth/login/login.css";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Settings" };

export default async function SettingsPage({ searchParams }: { searchParams: Promise<{ password?: string }> }) {
  const viewer = await getViewer();
  if (!viewer) redirect("/auth/login?returnTo=/settings");
  const quota = await orgQuota(viewer.org);
  const pct = quota.limit ? Math.min(100, (quota.used / quota.limit) * 100) : 0;
  const resets = new Date(quota.resets_at).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  const { password } = await searchParams;

  return (
    <AccountShell viewer={viewer} active="/settings" title="Settings" lede="Your organization, this month's classification, your password, API keys for the agent, enrollment keys for fleet-installed machines, and how to query the ledger from outside.">
      <div className="mm-grid">
        <section className="mm-card c6" aria-label="Organization">
          <header className="mm-card-head">
            <div><h3>Organization</h3><p>{viewer.org.kind === "personal" ? "A personal workspace: your own data." : "Everyone you invite joins this organization."}</p></div>
          </header>
          <dl className="mm-kv">
            <div><dt>Name</dt><dd>{viewer.org.name}</dd></div>
            <div><dt>Slug</dt><dd className="mm-mono">{viewer.org.slug}</dd></div>
            <div><dt>Your role</dt><dd>{viewer.role}</dd></div>
            <div><dt>Signed in as</dt><dd>{viewer.user.email}</dd></div>
          </dl>
          <footer className="mm-card-foot">
            <a href="/dashboard/team">Members and invitations</a>
          </footer>
        </section>

        <section className="mm-card c6" aria-label="Classification">
          <header className="mm-card-head">
            <div><h3>Classification</h3><p>Sessions this server labeled this month. Prompt samples pass through memory to the model and are never stored.</p></div>
          </header>
          <div className="mm-quota">
            <div className="mm-quota-n">
              <span className="num">{quota.used.toLocaleString("en-US")}</span>
              <small>{quota.limit == null ? " sessions" : ` of ${quota.limit.toLocaleString("en-US")} sessions`}</small>
            </div>
            {quota.limit != null ? (
              <div className="mm-meter" role="progressbar" aria-label="Quota used" aria-valuenow={quota.used} aria-valuemin={0} aria-valuemax={quota.limit}>
                <i style={{ width: `${pct}%`, background: pct >= 100 ? "var(--mm-negative)" : "var(--mm-accent)" }} />
              </div>
            ) : null}
            <p className="muted small">Resets {resets} (UTC).</p>
          </div>
        </section>

        <PasswordPanel status={password} />
        <ApiKeysPanel />
        <EnrollmentKeysPanel canManage={viewer.role === "owner" || viewer.role === "admin"} />
        <ApiMcpPanel />
      </div>
    </AccountShell>
  );
}
