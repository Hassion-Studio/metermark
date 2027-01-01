import { REPO_URL } from "@/lib/repo";
import { Wordmark } from "./Logo";

const LINKS: [string, string][] = [["/demo", "Demo"], ["/docs", "Docs"], [REPO_URL, "GitHub"]];

/** The docs header: a floating pill. */
export function Nav() {
  return (
    <header className="nav">
      <a href="#main-content" className="skip-link">Skip to content</a>
      <div className="wrap">
        <div className="nav-pill">
          <a href="/" className="brand" aria-label="Metermark"><Wordmark size={28} /></a>
          <nav className="nav-links" aria-label="Primary">
            {LINKS.map(([href, label]) => <a key={href} href={href}>{label}</a>)}
          </nav>
          <div className="nav-right"><a href="/dashboard" className="btn btn-primary">Dashboard</a></div>
        </div>
      </div>
    </header>
  );
}
