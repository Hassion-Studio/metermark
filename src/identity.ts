/**
 * Identity join: one person shows up under different logins across tools — Cursor's cached email,
 * a Claude oauth login, a work address on the admin API. Sessions are attributed to one email so
 * grouping by user_email means a human (site/content/docs/mdm.md §4). The order, highest first:
 *
 *   1. the fleet's answer     `user_email` from managed preferences, or METERMARK_USER_EMAIL
 *   2. the identity map       identity.json (repo config/, ~/.metermark/, or the managed `identity_map`):
 *                             the tool's login is a listed alias (or canonical) of a person
 *   3. the signed-in account  `user_email` in config.json, written by `metermark setup` / `login`
 *   4. the tool's own login   what the collector read from the tool's config dir
 *
 * When something above the tool login wins, the tool login is remembered as an alias of it
 * (db.ts `identity_aliases`) so `metermark status` can say which logins were folded into the person
 * and older rows can be moved in one UPDATE (pipeline.ts healAttribution).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir, type EffectiveConfig } from "./config.ts";

export interface Person { person: string; canonical: string; emails: string[]; team?: string | null }
export interface IdentityConfig { people: Person[] }

function readMap(p: string): IdentityConfig | null {
  if (!existsSync(p)) return null;
  try {
    const v = JSON.parse(readFileSync(p, "utf8")) as Partial<IdentityConfig> | null;
    return v && Array.isArray(v.people) ? { people: v.people } : null;
  } catch { return null; }
}

/** The checkout's config/identity.json (developers), or null. */
export function loadIdentity(root: string): IdentityConfig | null {
  return readMap(join(root, "config", "identity.json"));
}

/**
 * Every identity map that applies on this machine, merged in precedence order: the managed
 * `identity_map`, then ~/.metermark/identity.json, then the checkout's config/identity.json.
 */
export function loadIdentityMap(root: string, cfg?: Pick<EffectiveConfig, "identity_map">, home = dataDir()): IdentityConfig | null {
  const maps = [cfg?.identity_map ?? null, readMap(join(home, "identity.json")), loadIdentity(root)].filter((m): m is IdentityConfig => !!m);
  if (maps.length === 0) return null;
  return { people: maps.flatMap((m) => m.people) };
}

export function personOf(email: string | null, id: IdentityConfig | null): Person | null {
  if (!email || !id) return null;
  const e = email.toLowerCase();
  return id.people.find((p) => p.canonical.toLowerCase() === e || p.emails.some((a) => a.toLowerCase() === e)) ?? null;
}

export function canonicalEmail(email: string | null, id: IdentityConfig | null): string | null {
  return personOf(email, id)?.canonical ?? email;
}

// ---------- resolution ----------

export type IdentitySource = "managed" | "env" | "identity_map" | "account" | "tool" | "none";

export interface IdentityRules {
  /** The fleet's answer (managed `user_email` or METERMARK_USER_EMAIL); wins outright. */
  fleetEmail?: string | null;
  fleetSource?: "managed" | "env";
  /** The Metermark account this machine is signed in as (config.json `user_email`). */
  accountEmail?: string | null;
  map?: IdentityConfig | null;
}

export interface ResolvedIdentity {
  email: string | null;
  source: IdentitySource;
  /** The tool's own login when it differs from the resolved email — the alias to remember. */
  alias: string | null;
}

/** Rules from the effective configuration: which layer `user_email` came from decides whether it is the fleet's or the account's. */
export function identityRules(cfg: EffectiveConfig, map: IdentityConfig | null): IdentityRules {
  const src = cfg.sources.user_email;
  if (cfg.user_email && (src === "managed" || src === "env")) return { fleetEmail: cfg.user_email, fleetSource: src, map };
  return { accountEmail: cfg.user_email ?? null, map };
}

const same = (a: string | null, b: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** Who a session read from a tool belongs to. Pure; see the module comment for the order. */
export function resolveIdentity(toolEmail: string | null | undefined, r: IdentityRules): ResolvedIdentity {
  const tool = toolEmail?.trim() || null;
  const done = (email: string, source: IdentitySource): ResolvedIdentity => ({ email, source, alias: tool && !same(tool, email) ? tool : null });
  if (r.fleetEmail) return done(r.fleetEmail, r.fleetSource ?? "managed");
  const mapped = personOf(tool, r.map ?? null);
  if (mapped) return done(mapped.canonical, "identity_map");
  if (r.accountEmail) return done(canonicalEmail(r.accountEmail, r.map ?? null) ?? r.accountEmail, "account");
  return tool ? done(tool, "tool") : { email: null, source: "none", alias: null };
}

/** What `status` says about where the attribution comes from. */
export function describeIdentitySource(source: IdentitySource): string {
  switch (source) {
    case "managed": return "set by your organization (managed configuration)";
    case "env": return "METERMARK_USER_EMAIL";
    case "identity_map": return "identity map";
    case "account": return "your Metermark sign-in";
    case "tool": return "the tool's own login";
    default: return "no login found yet";
  }
}
