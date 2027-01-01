import { AccountMenu } from "@/components/AccountMenu";
import { Wordmark } from "@/components/Logo";
import type { Viewer } from "@/lib/auth/viewer";

const NAV = [["/dashboard", "Dashboard"], ["/dashboard/team", "Team"], ["/settings", "Settings"]] as const;

/** Single-column shell for the account pages: brand, section nav, account menu, then the page. */
export function AccountShell({ viewer, active, title, lede, children }: {
  viewer: Viewer; active: (typeof NAV)[number][0]; title: string; lede?: React.ReactNode; children: React.ReactNode;
}) {
  return (
    <div className="mm mm-single">
      <div className="mm-content">
        <header className="mm-topbar">
          <div className="mm-topbar-l">
            <a href="/dashboard" className="mm-brand" aria-label="Metermark dashboard"><Wordmark size={22} /></a>
            <nav className="mm-acct-nav" aria-label="Account">
              {NAV.map(([href, label]) => <a key={href} href={href} aria-current={active === href ? "page" : undefined}>{label}</a>)}
            </nav>
          </div>
          <div className="mm-topbar-r">
            <AccountMenu email={viewer.user.email} name={viewer.user.name} orgName={viewer.org.name} />
          </div>
        </header>
        <main className="mm-wrap mm-main">
          <div className="mm-sec-head"><div className="mm-sec-title"><h2>{title}</h2></div>{lede ? <p>{lede}</p> : null}</div>
          {children}
        </main>
      </div>
    </div>
  );
}
