import { REPO_URL } from "@/lib/repo";
import { Wordmark } from "./Logo";
import { ThemeToggle } from "./ThemeToggle";

const LINKS: [string, string][] = [["/dashboard", "Dashboard"], ["/demo", "Demo"], ["/docs", "Docs"], [REPO_URL, "GitHub"]];

export function Footer() {
  return (
    <footer className="footer">
      <div className="wrap">
        <div className="footer-row">
          <div className="brand"><Wordmark size={24} /></div>
          <nav className="footer-links t-sm" aria-label="Footer">
            {LINKS.map(([href, label]) => <a key={href} href={href}>{label}</a>)}
          </nav>
          <div className="footer-end">
            <ThemeToggle />
            <p className="t-caption muted">Open source, MIT licensed.</p>
          </div>
        </div>
      </div>
    </footer>
  );
}
