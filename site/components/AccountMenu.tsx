"use client";
/**
 * Account menu: avatar button → email, the org switcher, Team, Settings, Sign out. Drop it
 * into any `.mm` shell (dashboard top bar, account pages). Plain anchors on purpose: `/auth/logout`
 * must not be prefetched, and the account pages are full navigations.
 *
 * The switcher lists every org the person belongs to (GET /api/orgs/switch, fetched the first time
 * the menu opens) and switches with a plain form POST that sets the `mm_org` cookie and reloads the
 * current page — no client state to keep in sync.
 */
import { useEffect, useRef, useState } from "react";
import "./AccountMenu.css";

export interface MenuOrg { id: string; slug: string; name: string; kind: "personal" | "company"; plan: string; role: string }

function initialsOf(name: string | null | undefined, email: string): string {
  const src = (name?.trim() || email.split("@")[0] || "?").replace(/[._-]+/g, " ");
  const parts = src.split(/\s+/).filter(Boolean);
  const s = parts.length >= 2 ? parts[0][0] + parts[parts.length - 1][0] : src.slice(0, 2);
  return s.toUpperCase();
}

export function AccountMenu({ email, name, orgName }: { email: string; name?: string | null; orgName?: string | null }) {
  const [open, setOpen] = useState(false);
  const [orgs, setOrgs] = useState<{ current: string; list: MenuOrg[] } | null>(null);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (root.current && !root.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);

  useEffect(() => {
    if (!open || orgs) return;
    let cancelled = false;
    fetch("/api/orgs/switch", { headers: { accept: "application/json" } })
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { current: string; orgs: MenuOrg[] } | null) => { if (!cancelled && body) setOrgs({ current: body.current, list: body.orgs }); })
      .catch(() => { /* the menu still works without the switcher */ });
    return () => { cancelled = true; };
  }, [open, orgs]);

  const returnTo = typeof window !== "undefined" ? window.location.pathname + window.location.search : "/dashboard";
  const others = orgs ? orgs.list.filter((o) => o.id !== orgs.current) : [];

  return (
    <div className="mm-acct" ref={root}>
      <button type="button" className="mm-acct-btn" aria-haspopup="menu" aria-expanded={open} aria-label="Account menu" title={email} onClick={() => setOpen((o) => !o)}>
        <span className="mm-acct-avatar" aria-hidden="true">{initialsOf(name, email)}</span>
      </button>
      {open ? (
        <div className="mm-acct-menu" role="menu" aria-label="Account">
          <div className="mm-acct-id">
            <b>{name?.trim() || email}</b>
            {name?.trim() ? <small>{email}</small> : null}
            {orgName ? <small>{orgName}</small> : null}
          </div>
          {others.length ? (
            <div className="mm-acct-orgs" role="group" aria-label="Switch organization">
              <span className="mm-acct-orgs-label">Switch to</span>
              {others.map((o) => (
                <form key={o.id} method="post" action="/api/orgs/switch">
                  <input type="hidden" name="org_id" value={o.id} />
                  <input type="hidden" name="returnTo" value={returnTo} />
                  <button type="submit" role="menuitem" className="mm-acct-org">
                    <span className="mm-acct-org-mark" aria-hidden="true">{o.name[0]?.toUpperCase() ?? "?"}</span>
                    <span className="mm-acct-org-name">{o.name}</span>
                    <small>{o.kind === "personal" ? "personal" : o.role}</small>
                  </button>
                </form>
              ))}
            </div>
          ) : null}
          <a role="menuitem" href="/dashboard/team">Team<small>members · invitations</small></a>
          <a role="menuitem" href="/settings">Settings<small>org · quota · API keys</small></a>
          <a role="menuitem" href="/auth/logout" className="mm-acct-signout">Sign out</a>
        </div>
      ) : null}
    </div>
  );
}
