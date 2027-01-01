/**
 * Role gating, applied to the dataset once so every consumer agrees — the dashboard components,
 * the Read API, and the MCP tools all read the same `Dataset`, and none of them has to remember
 * who is asking.
 *
 *   owner / admin, or anyone in a personal org  →  scope "org":  the dataset untouched.
 *   member of a company org                     →  scope "self": their own rows stay as they are;
 *     everyone else's sessions and usage days keep their numbers (org aggregates need them) but
 *     carry a stable pseudonym instead of a name and email, `people` shrinks to the member, and
 *     `computeStats` / `allPeople` drop person-keyed rows that are not theirs.
 *
 * Pure module: no database, importable from client components.
 */
import { INSTALL_WHAT, installCommand, installCommandWindows } from "@/lib/install/command";
import { appBaseUrl } from "@/lib/urls";
import type { Role as OrgRole } from "@metermark/core/wire";
import type { Dataset, DatasetViewer, Person } from "./types";

export interface Access {
  role: OrgRole;
  /** The caller's email; null for an API key whose creator is unknown. */
  email: string | null;
  /** Personal orgs hold one person, so their owner sees everything regardless of role. */
  orgKind: "personal" | "company";
}

export const ORG_VIEWER: DatasetViewer = { scope: "org", email: null };

/** What the access resolves to. Only members of company orgs are narrowed. */
export function viewerFor(a: Access): DatasetViewer {
  if (a.orgKind === "personal" || a.role === "owner" || a.role === "admin") return ORG_VIEWER;
  return { scope: "self", email: a.email ? a.email.trim().toLowerCase() : null };
}

export const lowerEmail = (e: string | null | undefined): string => (e ?? "").trim().toLowerCase();

/** True when the dataset is narrowed to one person and `email` is not them. */
export function hiddenFrom(ds: Pick<Dataset, "viewer">, email: string | null | undefined): boolean {
  const v = ds.viewer;
  if (!v || v.scope === "org") return false;
  return !email || !v.email || lowerEmail(email) !== v.email;
}

const PSEUDONYM_DOMAIN = "redacted.metermark";

/** Stable per-person pseudonyms in first-seen order: teammate-1@…, "Teammate 1". */
function pseudonyms(emails: Iterable<string>): Map<string, { email: string; name: string }> {
  const out = new Map<string, { email: string; name: string }>();
  for (const e of emails) {
    const k = lowerEmail(e);
    if (!k || out.has(k)) continue;
    const n = out.size + 1;
    out.set(k, { email: `teammate-${n}@${PSEUDONYM_DOMAIN}`, name: `Teammate ${n}` });
  }
  return out;
}

function nameFromEmail(email: string): string {
  const local = email.split("@")[0] ?? email;
  return local.split(/[._-]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ") || email;
}

/**
 * Shape the org dataset for one viewer. Idempotent for scope "org". For scope "self" the caller's
 * own rows are untouched; everyone else is pseudonymised consistently across sessions and usage
 * days so counts and aggregates still add up, while no identity leaves the server.
 */
export function applyAccess(ds: Dataset, access: Access, self?: { email: string; name: string | null } | null): Dataset {
  const viewer = viewerFor(access);
  if (viewer.scope === "org") return { ...ds, viewer };
  const me = viewer.email;
  const everyone = [...ds.sessions.map((s) => s.user_email ?? ""), ...ds.usageDays.map((u) => u.user_email), ...ds.people.map((p) => p.email)];
  const others = pseudonyms(everyone.filter((e) => lowerEmail(e) !== me));
  const mask = (email: string | null): string | null => {
    if (!email) return email;
    const k = lowerEmail(email);
    return k === me ? email : (others.get(k)?.email ?? `teammate-0@${PSEUDONYM_DOMAIN}`);
  };
  const known = ds.people.find((p) => lowerEmail(p.email) === me);
  const person: Person | null = me
    ? (known ?? { email: self?.email ?? me, name: self?.name ?? nameFromEmail(self?.email ?? me), team: "—", role: "eng" })
    : null;
  // `user_id` is the vendor's id for the person — as identifying as the email, so it goes too.
  return {
    ...ds,
    viewer,
    people: person ? [person] : [],
    sessions: ds.sessions.map((s) => (lowerEmail(s.user_email) === me ? s : { ...s, user_email: mask(s.user_email), user_id: null })),
    usageDays: ds.usageDays.map((u) => (lowerEmail(u.user_email) === me ? u : { ...u, user_email: mask(u.user_email) ?? u.user_email })),
  };
}

/** True when nothing has been ingested for this org yet: no sessions, no usage days, no import. */
export function isEmptyDataset(ds: Pick<Dataset, "sessions" | "usageDays" | "last_import">): boolean {
  return ds.sessions.length === 0 && ds.usageDays.length === 0 && !ds.last_import;
}

/**
 * The line every API and MCP answer carries while the org is empty, so a client (or the person
 * reading it) knows the next step instead of guessing why every number is zero.
 */
export function emptyHint(ds: Pick<Dataset, "sessions" | "usageDays" | "last_import">, base: string = appBaseUrl()): string | undefined {
  if (!isEmptyDataset(ds)) return undefined;
  return "Nothing has been ingested for this organization yet, so every figure is zero. The server cannot read a laptop; on the machine that has the sessions run: "
    + installCommand(base)
    + " — it " + INSTALL_WHAT + `. On Windows, in PowerShell: ${installCommandWindows(base)}. Data appears after the first sync; details at ${base}/docs/self-install.`;
}
