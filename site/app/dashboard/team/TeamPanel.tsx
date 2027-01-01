"use client";
/**
 * The team page's interactive half: roster with role menus and removal, the invite form, and the
 * invitation list. Every action POSTs to /api/team/* and replaces the view with what the server
 * returns, so what you see is always what the database holds.
 */
import { useState, type FormEvent } from "react";
import type { Role } from "@metermark/core/wire";
import type { TeamView } from "@/lib/team/view";

type Notice = { kind: "ok" | "err"; text: string; url?: string };

const ROLE_HELP: Record<Role, string> = {
  owner: "Everything, including other owners.",
  admin: "Everyone's ledger, invitations, roles below owner.",
  member: "Team aggregates and their own ledger.",
};

function fmtDate(pg: string): string {
  if (!pg) return "—";
  const d = new Date(pg.includes("T") ? pg : pg.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00"));
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

function initials(name: string | null, email: string): string {
  const src = (name?.trim() || email.split("@")[0] || "?").replace(/[._-]+/g, " ");
  const parts = src.split(/\s+/).filter(Boolean);
  return (parts.length >= 2 ? parts[0][0] + parts[parts.length - 1][0] : src.slice(0, 2)).toUpperCase();
}

async function call<T>(url: string, init: RequestInit): Promise<{ ok: true; body: T } | { ok: false; message: string }> {
  try {
    const r = await fetch(url, { ...init, headers: { accept: "application/json", ...(init.body ? { "content-type": "application/json" } : {}), ...(init.headers ?? {}) } });
    const body = (await r.json().catch(() => ({}))) as T & { message?: string };
    if (!r.ok) return { ok: false, message: body.message ?? "Something went wrong. Try again." };
    return { ok: true, body };
  } catch {
    return { ok: false, message: "Network error. Try again." };
  }
}

export function TeamPanel({ initial }: { initial: TeamView }) {
  const [view, setView] = useState<TeamView>(initial);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"member" | "admin">("member");
  const [company, setCompany] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const me = view.viewer;
  const isOwner = me.role === "owner";

  async function refresh() {
    const r = await call<TeamView>("/api/team", { method: "GET" });
    if (r.ok) setView(r.body);
  }

  async function invite(e: FormEvent) {
    e.preventDefault();
    setBusy("invite");
    setNotice(null);
    const r = await call<{ invitation: { email: string }; url: string; emailed: boolean }>("/api/team/invites", { method: "POST", body: JSON.stringify({ email, role }) });
    setBusy(null);
    if (!r.ok) { setNotice({ kind: "err", text: r.message }); return; }
    setEmail("");
    setNotice(r.body.emailed
      ? { kind: "ok", text: `Invitation sent to ${r.body.invitation.email}. It expires in 7 days.` }
      : { kind: "ok", text: `Invitation created for ${r.body.invitation.email}. Email is not configured on this deployment, so send them this link (it only works for that address):`, url: r.body.url });
    await refresh();
  }

  async function setMemberRole(userId: string, next: Role) {
    setBusy(userId);
    setNotice(null);
    const r = await call<{ members: TeamView["members"] }>(`/api/team/members/${userId}`, { method: "PATCH", body: JSON.stringify({ role: next }) });
    setBusy(null);
    if (!r.ok) { setNotice({ kind: "err", text: r.message }); return; }
    setView((v) => ({ ...v, members: r.body.members }));
  }

  async function remove(userId: string) {
    setBusy(userId);
    setNotice(null);
    const r = await call<{ members: TeamView["members"] }>(`/api/team/members/${userId}`, { method: "DELETE" });
    setBusy(null);
    setConfirmRemove(null);
    if (!r.ok) { setNotice({ kind: "err", text: r.message }); return; }
    setView((v) => ({ ...v, members: r.body.members }));
    setNotice({ kind: "ok", text: "Removed." });
  }

  async function revoke(id: string) {
    setBusy(id);
    setNotice(null);
    const r = await call<{ invitations: TeamView["invitations"] }>(`/api/team/invites/${id}`, { method: "DELETE" });
    setBusy(null);
    if (!r.ok) { setNotice({ kind: "err", text: r.message }); return; }
    setView((v) => ({ ...v, invitations: r.body.invitations }));
  }

  async function nameCompany(e: FormEvent) {
    e.preventDefault();
    setBusy("convert");
    setNotice(null);
    const r = await call<{ org: TeamView["org"] }>("/api/team/convert", { method: "POST", body: JSON.stringify({ name: company }) });
    setBusy(null);
    if (!r.ok) { setNotice({ kind: "err", text: r.message }); return; }
    window.location.reload();
  }

  const rolesFor = (target: TeamView["members"][number]): Role[] => {
    if (!view.canManage || target.userId === me.userId) return [target.role];
    if (isOwner) return ["owner", "admin", "member"];
    return target.role === "owner" ? [target.role] : ["admin", "member"];
  };
  const canRemove = (target: TeamView["members"][number]) => view.canManage && target.userId !== me.userId && (isOwner || target.role !== "owner");
  const pending = view.invitations.filter((i) => i.status === "pending");
  const settled = view.invitations.filter((i) => i.status !== "pending");

  return (
    <div className="mm-grid mm-team">
      {notice ? (
        <div className={`c12 mm-notice ${notice.kind === "ok" ? "mm-notice-ok" : "mm-notice-err"}`} role={notice.kind === "ok" ? "status" : "alert"}>
          <i />
          <span>
            {notice.text}
            {notice.url && notice.kind === "ok" ? <> <code className="mm-team-link">{notice.url}</code> <button type="button" className="mm-btn mm-btn-outline mm-btn-xs" onClick={() => { void navigator.clipboard?.writeText(notice.url!); }}>Copy link</button></> : null}
          </span>
        </div>
      ) : null}

      <section className="mm-card c8" aria-label="Members">
        <header className="mm-card-head">
          <div>
            <h3>Members</h3>
            <p>{view.canManage ? "Roles decide what each person sees and can change. Removing someone also stops the API keys they created." : "Owners and admins manage the team; you see your own membership."}</p>
          </div>
          <div className="mm-badges"><span className="mm-badge"><i style={{ background: "var(--mm-accent)" }} />{view.members.length} {view.members.length === 1 ? "member" : "members"}</span></div>
        </header>
        <div className="mm-tablewrap">
          <table className="mm-table mm-table-static">
            <thead><tr><th>Person</th><th>Role</th><th>Joined</th>{view.canManage ? <th className="num"> </th> : null}</tr></thead>
            <tbody>
              {view.members.map((m) => {
                const roles = rolesFor(m);
                return (
                  <tr key={m.userId}>
                    <td>
                      <span className="mm-team-person">
                        <span className="mm-avatar" aria-hidden="true">{initials(m.name, m.email)}</span>
                        <span><b>{m.name?.trim() || m.email}</b><small>{m.email}{m.userId === me.userId ? " · you" : ""}</small></span>
                      </span>
                    </td>
                    <td>
                      {roles.length > 1 ? (
                        <select className="mm-select" value={m.role} disabled={busy != null} aria-label={`Role for ${m.email}`} title={ROLE_HELP[m.role]} onChange={(e) => void setMemberRole(m.userId, e.target.value as Role)}>
                          {roles.map((r) => <option key={r} value={r}>{r}</option>)}
                        </select>
                      ) : <span className="mm-badge role" title={ROLE_HELP[m.role]}>{m.role}</span>}
                    </td>
                    <td className="muted">{fmtDate(m.joinedAt)}</td>
                    {view.canManage ? (
                      <td className="num">
                        {canRemove(m) ? (confirmRemove === m.userId ? (
                          <span className="mm-team-confirm">
                            <button type="button" className="mm-btn mm-btn-outline mm-btn-xs mm-btn-danger" disabled={busy != null} onClick={() => void remove(m.userId)}>{busy === m.userId ? "Removing…" : "Confirm remove"}</button>
                            <button type="button" className="mm-btn mm-btn-ghost mm-btn-xs" disabled={busy != null} onClick={() => setConfirmRemove(null)}>Cancel</button>
                          </span>
                        ) : (
                          <button type="button" className="mm-btn mm-btn-ghost mm-btn-xs" disabled={busy != null} onClick={() => setConfirmRemove(m.userId)}>Remove</button>
                        )) : null}
                      </td>
                    ) : null}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <footer className="mm-card-foot">
          <span><b>owner</b> {ROLE_HELP.owner} · <b>admin</b> {ROLE_HELP.admin} · <b>member</b> {ROLE_HELP.member}</span>
        </footer>
      </section>

      <section className="mm-card c4" aria-label="Invite">
        <header className="mm-card-head"><div><h3>Invite someone</h3><p>They get a link that works only for their address, by email when this server can send it, otherwise for you to copy.</p></div></header>
        {view.canInvite ? (
          <form className="mm-team-form" onSubmit={(e) => void invite(e)}>
            <input className="mm-input" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@company.com" aria-label="Email address" autoComplete="off" />
            <select className="mm-select" value={role} onChange={(e) => setRole(e.target.value as "member" | "admin")} aria-label="Role">
              <option value="member">member</option>
              <option value="admin">admin</option>
            </select>
            <button type="submit" className="mm-btn mm-btn-primary" disabled={busy === "invite" || !email}>{busy === "invite" ? "Sending…" : "Send invitation"}</button>
          </form>
        ) : view.gate ? (
          <div className="mm-team-gate">
            <p className="mm-note">{view.gate.message}</p>
            {isOwner ? (
              <form className="mm-team-form" onSubmit={(e) => void nameCompany(e)}>
                <input className="mm-input" required minLength={2} maxLength={80} value={company} onChange={(e) => setCompany(e.target.value)} placeholder="Organization name" aria-label="Organization name" />
                <button type="submit" className="mm-btn mm-btn-primary" disabled={busy === "convert" || company.trim().length < 2}>{busy === "convert" ? "Saving…" : "Name the organization"}</button>
              </form>
            ) : <p className="mm-note">Ask an owner to do this.</p>}
          </div>
        ) : (
          <p className="mm-note">Only owners and admins can invite people.</p>
        )}
      </section>

      {view.canManage ? (
        <section className="mm-card c12" aria-label="Invitations">
          <header className="mm-card-head">
            <div><h3>Invitations</h3><p>Open links expire after 7 days. Revoking one stops the link at once; re-inviting the same address sends a fresh one.</p></div>
            <div className="mm-badges"><span className="mm-badge"><i style={{ background: pending.length ? "var(--mm-orange)" : "var(--mm-silver)" }} />{pending.length} pending</span></div>
          </header>
          {view.invitations.length === 0 ? <p className="mm-note">No invitations yet.</p> : (
            <div className="mm-tablewrap">
              <table className="mm-table mm-table-static">
                <thead><tr><th>Email</th><th>Role</th><th>Invited by</th><th>Status</th><th>Expires</th><th className="num"> </th></tr></thead>
                <tbody>
                  {[...pending, ...settled].map((i) => (
                    <tr key={i.id} className={i.status === "pending" ? "" : "mm-team-settled"}>
                      <td>{i.email}</td>
                      <td><span className="mm-badge role">{i.role}</span></td>
                      <td className="muted">{i.invitedBy ? (i.invitedBy.name?.trim() || i.invitedBy.email) : "—"}</td>
                      <td><span className={`mm-badge mm-team-status-${i.status}`}><i />{i.status}</span></td>
                      <td className="muted">{fmtDate(i.expiresAt)}</td>
                      <td className="num">{i.status === "pending" ? <button type="button" className="mm-btn mm-btn-ghost mm-btn-xs" disabled={busy != null} onClick={() => void revoke(i.id)}>{busy === i.id ? "Revoking…" : "Revoke"}</button> : null}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : null}
    </div>
  );
}
