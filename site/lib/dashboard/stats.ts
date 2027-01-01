/**
 * Every number on the dashboard, computed from the dataset for one period. Pure functions over
 * `sessions` and `usage_days`; the two tables are never summed together — any figure that
 * touches both is labeled with its source. In the authenticated build these become the JSON
 * endpoints served over the SQLite store; the UI reads the same `Stats` shape either way.
 */
import { thinkingReport, type ThinkingReport } from "@metermark/core/thinking";
import { tierOf, PRICES, type ModelTier } from "./pricing";
import { INTENTS, intentColor, intentName } from "./taxonomy";
import { dayKey } from "./format";
import type { Dataset, Person, SessionRecord } from "./types";

export type PeriodKey = "7d" | "30d" | "90d";
export interface Period { key: PeriodKey; days: number; from: Date; to: Date; prevFrom: Date; label: string; bucket: "day" | "week" }

export function makePeriod(key: PeriodKey, now: Date): Period {
  const days = key === "7d" ? 7 : key === "30d" ? 30 : 90;
  const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1);
  const prevFrom = new Date(from); prevFrom.setDate(prevFrom.getDate() - days);
  return { key, days, from, to: now, prevFrom, label: key === "7d" ? "Last 7 days" : key === "30d" ? "Last 30 days" : "Last quarter", bucket: days <= 14 ? "day" : "week" };
}

export interface Slice { key: string; name: string; cost: number; share: number; sessions: number; color: string }
export interface Bucket { t: Date; label: string }
export interface Series { key: string; name: string; color: string; values: number[] }

export interface PersonProfile {
  person: Person; spend: number; sessions: number; spend7: number[]; topIntent: string | null; topModel: string | null;
  commits: number; prs: number; outcomePer100: number | null; minutesPerPrompt: number; acceptRate: number | null; leverage: number; harnesses: string[];
}

export interface Stats {
  period: Period;
  sessions: SessionRecord[]; // in period, newest first
  receipt: {
    items: Slice[]; personal: { cost: number; sessions: number }; unlabeled: { cost: number; sessions: number };
    total: number; sessions: number; people: number; tools: string[]; basis: { list: number; partial: number; unpriced: number; unpricedSessions: number };
    prevTotal: number;
  };
  daily: { t: Date; cost: number; sessions: number }[];
  kpis: {
    leverage: { listTotal: number; seatCost: number | null; ratio: number | null; source: string | null };
    outcome: { perCommit: number | null; perPr: number | null; commits: number; prs: number; prevPerCommit: number | null };
    human: { minutesPerPrompt: number; activeMs: number; prompts: number; prevMinutesPerPrompt: number };
    coverage: { full: number; metadata: number; none: number; fullSessions: number; totalSessions: number };
    delegation: { share: number; prevShare: number; buckets: Bucket[]; values: number[] };
  };
  dollar: { vendor: Slice[]; tier: Slice[]; project: Slice[]; intent: Slice[] };
  burn: { grid: number[][]; max: number; total: number };
  /** Delivered thinking per model × effort, split at the period's midpoint for drift (@metermark/core/thinking). */
  thinking: ThinkingReport;
  cache: { savedUsd: number; hitRatio: number; readTokens: number; freshTokens: number; writeTokens: number; readCostUsd: number; writeCostUsd: number; wasted5mUsd: number; wastedSessions: number; spendShare: number };
  reconciliation: { rows: { email: string; name: string; day: string; source: string; harness: string; adminUsd: number; localUsd: number; localBasis: string; drift: number }[]; pairs: number; adminTotal: number; localTotal: number; drift: number; fixture: boolean };
  adoption: { weekly: { t: Date; users: number }[]; activeNow: number; covered: number; newPeople: Person[]; quiet: { person: Person; lastSeen: string; days: number; seatUsd: number }[]; dormantUsd: number };
  profiles: PersonProfile[];
  concentration: { ranked: { person: Person; spend: number; share: number }[]; topDecileShare: number; topDecile: number; top3Share: number; second: { person: Person; spend: number } | null };
  fingerprints: { person: Person; spend: number; mix: { label: string; share: number; color: string }[]; hours: number[] }[];
  intentOverTime: { buckets: Bucket[]; series: Series[] };
  shapes: { points: { id: string; activeMin: number; cost: number; intent: string | null; label: string | null; harness: string; labelIt: boolean }[]; colored: string[] };
  work: { slices: { key: string; name: string; cost: number; share: number; sessions: number; confidence: number | null }[]; labeledShare: number };
  topics: { gaining: { topic: string; now: number; prev: number; delta: number }[]; fading: { topic: string; now: number; prev: number; delta: number }[] };
  autonomy: { buckets: Bucket[]; values: number[]; current: number; prev: number };
  roster: { person: Person; sources: string[]; daysActive: number; requests: number; tokens: number; vendorUsd: number; acceptRate: number | null; tabsAccepted: number; commits: number; linesAdded: number }[];
  coverage: { id: string; sessions: number; cost: number; labeled: number; users: number; lastAt: string | null; rows: number }[];
  privacy: { avgRecordBytes: number; storeBytes: number; sessionsTotal: number; corrections: number };
  /**
   * The agents behind the period's local rows, by version: who is behind, and so whose history has not
   * been re-derived. `profile` is what that agent's collectors derived (src/db.ts PROFILE_VERSION); null
   * means an agent from before either was recorded. Sorted newest agent first.
   */
  agents: { agentVersion: string | null; profile: number | null; sessions: number; people: number; lastAt: string }[];
  /** The newest profile version any row in the period carries: what "current" means for this org. */
  profileCurrent: number | null;
  week: { kind: string; text: string }[];
}

const sum = <T,>(arr: T[], f: (x: T) => number): number => arr.reduce((a, x) => a + f(x), 0);
const by = <T,>(arr: T[], key: (x: T) => string): Map<string, T[]> => { const m = new Map<string, T[]>(); for (const x of arr) { const k = key(x); const a = m.get(k); if (a) a.push(x); else m.set(k, [x]); } return m; };
const startOfWeek = (d: Date): Date => { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); const day = (x.getDay() + 6) % 7; x.setDate(x.getDate() - day); return x; };
const inRange = (s: SessionRecord, from: Date, to: Date): boolean => { const t = new Date(s.started_at).getTime(); return t >= from.getTime() && t <= to.getTime(); };

function buckets(period: Period): Bucket[] {
  const out: Bucket[] = [];
  if (period.bucket === "day") {
    for (let d = new Date(period.from); d <= period.to; d.setDate(d.getDate() + 1)) out.push({ t: new Date(d), label: d.toLocaleDateString(undefined, { weekday: "short" }) });
  } else {
    for (let d = startOfWeek(period.from); d <= period.to; d.setDate(d.getDate() + 7)) out.push({ t: new Date(d), label: d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) });
  }
  return out;
}
const bucketIndex = (bs: Bucket[], iso: string): number => { const t = new Date(iso).getTime(); let i = 0; while (i + 1 < bs.length && bs[i + 1].t.getTime() <= t) i++; return i; };

function slices(ss: SessionRecord[], key: (s: SessionRecord) => string, name: (k: string) => string, color: (k: string) => string, total: number, order?: string[]): Slice[] {
  const m = by(ss, key);
  const out: Slice[] = [...m.entries()].map(([k, arr]) => ({ key: k, name: name(k), cost: sum(arr, (s) => s.cost_usd), sessions: arr.length, share: 0, color: color(k) }));
  for (const o of out) o.share = total ? o.cost / total : 0;
  if (order) out.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
  else out.sort((a, b) => b.cost - a.cost);
  return out;
}

const TIER_COLOR: Record<ModelTier, string> = { frontier: "var(--mm-ord3)", mid: "var(--mm-ord2)", small: "var(--mm-ord1)", unpriced: "var(--mm-unlabeled)" };
const VENDOR_NAMES: Record<string, string> = { anthropic: "Anthropic", openai: "OpenAI", cursor: "Cursor", google: "Google", github: "GitHub", unknown: "Other" };
const fmtK = (n: number) => (n >= 1e4 ? `$${(n / 1e3).toFixed(1)}k` : n >= 1e3 ? `$${(n / 1e3).toFixed(2)}k` : `$${n.toFixed(n < 100 ? 2 : 0)}`);
const shortM = (m: string) => m.replace(/^claude-/, "").replace(/-(\d)-(\d)$/, "-$1.$2");

export function computeStats(ds: Dataset, period: Period): Stats {
  const all = ds.sessions;
  const cur = all.filter((s) => inRange(s, period.from, period.to));
  const prev = all.filter((s) => inRange(s, period.prevFrom, period.from) && new Date(s.started_at) < period.from);
  const total = sum(cur, (s) => s.cost_usd);
  const prevTotal = sum(prev, (s) => s.cost_usd);
  const personByEmail = new Map(ds.people.map((p) => [p.email, p]));
  const bs = buckets(period);
  const seatMonthly = ds.seats ? sum(ds.seats.plans, (p) => p.per_seat_month * p.seats) : null;
  const seatCost = seatMonthly == null ? null : seatMonthly * (period.days / 30);

  // ---- receipt
  const labeled = cur.filter((s) => s.intent);
  const workSs = labeled.filter((s) => s.work_relatedness !== "personal");
  const personalSs = labeled.filter((s) => s.work_relatedness === "personal");
  const unlabeledSs = cur.filter((s) => !s.intent);
  const items = slices(workSs, (s) => s.intent!, intentName, intentColor, total);
  const receipt: Stats["receipt"] = {
    items, personal: { cost: sum(personalSs, (s) => s.cost_usd), sessions: personalSs.length }, unlabeled: { cost: sum(unlabeledSs, (s) => s.cost_usd), sessions: unlabeledSs.length },
    total, sessions: cur.length, people: new Set(cur.map((s) => s.user_email)).size, tools: [...new Set(cur.map((s) => s.harness))],
    basis: { list: sum(cur.filter((s) => s.cost_basis === "list"), (s) => s.cost_usd), partial: sum(cur.filter((s) => s.cost_basis === "partial"), (s) => s.cost_usd), unpriced: 0, unpricedSessions: cur.filter((s) => s.cost_basis === "unpriced").length },
    prevTotal,
  };

  // ---- daily
  const dailyMap = by(cur, (s) => dayKey(new Date(s.started_at)));
  const daily: Stats["daily"] = [];
  for (let d = new Date(period.from); d <= period.to; d.setDate(d.getDate() + 1)) { const arr = dailyMap.get(dayKey(d)) ?? []; daily.push({ t: new Date(d), cost: sum(arr, (s) => s.cost_usd), sessions: arr.length }); }

  // ---- kpis
  const commits = sum(cur, (s) => s.commits), prs = sum(cur, (s) => s.prs);
  const prevCommits = sum(prev, (s) => s.commits);
  const activeMs = sum(cur, (s) => s.active_ms), prompts = sum(cur, (s) => s.human_turns);
  const prevActive = sum(prev, (s) => s.active_ms), prevPrompts = sum(prev, (s) => s.human_turns);
  const covFull = sum(cur.filter((s) => s.semantic_coverage === "full"), (s) => s.cost_usd);
  const covMeta = sum(cur.filter((s) => s.semantic_coverage === "metadata"), (s) => s.cost_usd);
  const covNone = sum(cur.filter((s) => s.semantic_coverage === "none"), (s) => s.cost_usd);
  const delegShare = total ? sum(cur, (s) => s.subagent_cost_usd) / total : 0;
  const prevDeleg = prevTotal ? sum(prev, (s) => s.subagent_cost_usd) / prevTotal : 0;
  const delegVals = bs.map(() => ({ sub: 0, all: 0 }));
  for (const s of cur) { const i = bucketIndex(bs, s.started_at); delegVals[i].sub += s.subagent_cost_usd; delegVals[i].all += s.cost_usd; }
  const kpis: Stats["kpis"] = {
    leverage: { listTotal: total, seatCost, ratio: seatCost ? total / seatCost : null, source: ds.seats?.source ?? null },
    outcome: { perCommit: commits ? total / commits : null, perPr: prs ? total / prs : null, commits, prs, prevPerCommit: prevCommits ? prevTotal / prevCommits : null },
    human: { minutesPerPrompt: prompts ? activeMs / 6e4 / prompts : 0, activeMs, prompts, prevMinutesPerPrompt: prevPrompts ? prevActive / 6e4 / prevPrompts : 0 },
    coverage: { full: total ? covFull / total : 0, metadata: total ? covMeta / total : 0, none: total ? covNone / total : 0, fullSessions: cur.filter((s) => s.semantic_coverage === "full").length, totalSessions: cur.length },
    delegation: { share: delegShare, prevShare: prevDeleg, buckets: bs, values: delegVals.map((v) => (v.all ? v.sub / v.all : 0)) },
  };

  // ---- where a dollar goes
  const inkRamp = (i: number) => `var(--mm-ink${Math.min(5, i + 1)})`;
  const vendor = slices(cur, (s) => s.vendor, (k) => VENDOR_NAMES[k] ?? k, () => "", total).map((s, i) => ({ ...s, color: inkRamp(i) }));
  const tier = slices(cur, (s) => tierOf(s.primary_model), (k) => ({ frontier: "Frontier", mid: "Mid", small: "Small", unpriced: "Unpriced" })[k] ?? k, (k) => TIER_COLOR[k as ModelTier], total, ["frontier", "mid", "small", "unpriced"]);
  const project = slices(cur, (s) => s.project ?? "(unmapped)", (k) => k, () => "", total).map((s, i) => ({ ...s, color: inkRamp(i) }));
  const intent = slices(cur, (s) => s.intent ?? "unlabeled", (k) => (k === "unlabeled" ? "Unlabeled" : intentName(k)), (k) => (k === "unlabeled" ? "var(--mm-unlabeled)" : intentColor(k)), total);
  const dollar = { vendor, tier, project, intent };

  // ---- burn calendar (local time)
  const grid: number[][] = Array.from({ length: 7 }, () => Array(24).fill(0) as number[]);
  for (const s of cur) { const d = new Date(s.started_at); grid[d.getDay()][d.getHours()] += s.cost_usd; }
  const burn = { grid, max: Math.max(...grid.flat()), total };

  // ---- cache economics
  let readTokens = 0, freshTokens = 0, writeTokens = 0, savedUsd = 0, readCostUsd = 0, writeCostUsd = 0, wasted5mUsd = 0, wastedSessions = 0;
  for (const s of cur) {
    for (const [m, u] of Object.entries(s.models)) {
      const p = PRICES[m]; if (!p) continue;
      readTokens += u.cache_read; freshTokens += u.input; writeTokens += u.cache_write_5m + u.cache_write_1h;
      savedUsd += (u.cache_read * (p.input - p.cache_read)) / 1e6;
      readCostUsd += (u.cache_read * p.cache_read) / 1e6;
      writeCostUsd += (u.cache_write_5m * p.cache_write_5m + u.cache_write_1h * p.cache_write_1h) / 1e6;
      if (s.api_requests <= 2 && u.cache_write_5m > 0) wasted5mUsd += (u.cache_write_5m * p.cache_write_5m) / 1e6;
    }
    if (s.api_requests <= 2 && s.cache_write_tokens > 0) wastedSessions++;
  }
  const cache = { savedUsd, hitRatio: readTokens + freshTokens + writeTokens ? readTokens / (readTokens + freshTokens + writeTokens) : 0, readTokens, freshTokens, writeTokens, readCostUsd, writeCostUsd, wasted5mUsd, wastedSessions, spendShare: total ? (readCostUsd + writeCostUsd) / total : 0 };

  // ---- reconciliation: same person + day in both tables
  const localByKey = new Map<string, SessionRecord[]>();
  for (const s of cur) { const k = `${s.user_email}|${s.harness}|${dayKey(new Date(s.started_at))}`; const a = localByKey.get(k) ?? []; a.push(s); localByKey.set(k, a); }
  const udCur = ds.usageDays.filter((u) => { const t = new Date(u.day + "T12:00:00").getTime(); return t >= period.from.getTime() && t <= period.to.getTime(); });
  const recRows: Stats["reconciliation"]["rows"] = [];
  for (const u of udCur) {
    const local = localByKey.get(`${u.user_email}|${u.harness}|${u.day}`);
    if (!local) continue;
    const localUsd = sum(local, (s) => s.cost_usd);
    const bases = new Set(local.map((s) => s.cost_basis));
    recRows.push({ email: u.user_email, name: personByEmail.get(u.user_email)?.name ?? u.user_email, day: u.day, source: u.source, harness: u.harness, adminUsd: u.cost_usd, localUsd, localBasis: bases.has("partial") ? "partial" : bases.has("unpriced") ? "unpriced" : "list", drift: localUsd ? (u.cost_usd - localUsd) / localUsd : 0 });
  }
  recRows.sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : b.adminUsd - a.adminUsd));
  const recList = recRows.filter((r) => r.localBasis === "list");
  const adminTotal = sum(recList, (r) => r.adminUsd), localTotal = sum(recList, (r) => r.localUsd);
  const reconciliation = { rows: recRows, pairs: recRows.length, adminTotal, localTotal, drift: localTotal ? (adminTotal - localTotal) / localTotal : 0, fixture: ds.coverage.some((c) => c.writes === "usage_days" && c.fixture) };

  // ---- adoption (people facts are all-time; the weekly series is period-scoped)
  const firstSeen = new Map<string, string>(), lastSeen = new Map<string, string>();
  for (const s of all) { if (!s.user_email) continue; const f = firstSeen.get(s.user_email); if (!f || s.started_at < f) firstSeen.set(s.user_email, s.started_at); const l = lastSeen.get(s.user_email); if (!l || s.started_at > l) lastSeen.set(s.user_email, s.started_at); }
  const weekly: { t: Date; users: number }[] = [];
  for (let d = startOfWeek(period.from); d <= period.to; d.setDate(d.getDate() + 7)) { const end = new Date(d); end.setDate(end.getDate() + 7); weekly.push({ t: new Date(d), users: new Set(all.filter((s) => inRange(s, d, end)).map((s) => s.user_email)).size }); }
  const now = period.to;
  const sevenAgo = new Date(now.getTime() - 7 * 86400_000), thirtyAgo = new Date(now.getTime() - 30 * 86400_000), fourteenAgo = new Date(now.getTime() - 14 * 86400_000);
  const activeNow = new Set(all.filter((s) => inRange(s, sevenAgo, now)).map((s) => s.user_email)).size;
  const newPeople = ds.people.filter((p) => { const f = firstSeen.get(p.email); return f && new Date(f) >= thirtyAgo; });
  const seatPerPerson = seatMonthly && ds.org.people ? seatMonthly / ds.org.people : 0;
  const quiet = ds.people.filter((p) => { const l = lastSeen.get(p.email); return l && new Date(l) < fourteenAgo; }).map((p) => { const l = lastSeen.get(p.email)!; return { person: p, lastSeen: l, days: Math.floor((now.getTime() - new Date(l).getTime()) / 86400_000), seatUsd: seatPerPerson }; }).sort((a, b) => b.days - a.days);
  const adoption = { weekly, activeNow, covered: ds.org.people, newPeople, quiet, dormantUsd: sum(quiet, (q) => q.seatUsd) };

  // ---- leverage profiles
  const perPerson = by(cur.filter((s) => s.user_email), (s) => s.user_email!);
  const udByPerson = by(udCur, (u) => u.user_email);
  const last7 = Array.from({ length: 7 }, (_, i) => dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6 + i)));
  const profilesRaw: PersonProfile[] = [...perPerson.entries()].map(([email, ss]) => {
    const person = personByEmail.get(email) ?? { email, name: email, team: "—", role: "eng" as const };
    const spend = sum(ss, (s) => s.cost_usd);
    const spend7 = last7.map((k) => sum(ss.filter((s) => dayKey(new Date(s.started_at)) === k), (s) => s.cost_usd));
    const top = (f: (s: SessionRecord) => string | null) => { const m = new Map<string, number>(); for (const s of ss) { const k = f(s); if (k) m.set(k, (m.get(k) ?? 0) + s.cost_usd); } return [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null; };
    const c = sum(ss, (s) => s.commits), p = sum(ss, (s) => s.prs);
    const hp = sum(ss, (s) => s.human_turns);
    const ud = udByPerson.get(email) ?? [];
    const acc = sum(ud, (u) => u.tool_accepts), rej = sum(ud, (u) => u.tool_rejects);
    return { person, spend, sessions: ss.length, spend7, topIntent: top((s) => s.intent), topModel: top((s) => s.primary_model), commits: c, prs: p, outcomePer100: c ? (c + 2 * p) / (spend / 100) : null, minutesPerPrompt: hp ? sum(ss, (s) => s.active_ms) / 6e4 / hp : 0, acceptRate: acc + rej ? acc / (acc + rej) : null, leverage: 0, harnesses: [...new Set(ss.map((s) => s.harness))] };
  });
  const pctRank = (vals: number[], v: number) => (vals.length <= 1 ? 1 : vals.filter((x) => x < v).length / (vals.length - 1));
  const mpp = profilesRaw.map((p) => p.minutesPerPrompt);
  for (const p of profilesRaw) {
    const peers = profilesRaw.filter((q) => q.person.role === p.person.role && q.outcomePer100 != null).map((q) => q.outcomePer100!);
    const o = p.outcomePer100 != null && peers.length > 1 ? pctRank(peers, p.outcomePer100) : 0.5;
    p.leverage = 0.6 * pctRank(mpp, p.minutesPerPrompt) + 0.4 * o;
  }
  // rank by leverage, but a handful of sessions is not evidence: thin profiles sort after the rest
  const MIN_SESSIONS = Math.max(4, Math.round(period.days / 5));
  const solid = (p: PersonProfile) => p.sessions >= MIN_SESSIONS && p.spend7.some((v) => v > 0);
  const profiles = [...profilesRaw].sort((a, b) => Number(solid(b)) - Number(solid(a)) || b.leverage - a.leverage);

  // ---- concentration
  const ranked = profilesRaw.map((p) => ({ person: p.person, spend: p.spend, share: total ? p.spend / total : 0 })).sort((a, b) => b.spend - a.spend);
  const topDecile = Math.max(1, Math.round(ranked.length / 10));
  const concentration = { ranked, topDecile, topDecileShare: sum(ranked.slice(0, topDecile), (r) => r.share), top3Share: sum(ranked.slice(0, 3), (r) => r.share), second: ranked[1] ? { person: ranked[1].person, spend: ranked[1].spend } : null };

  // ---- fingerprints
  const SLOTTED = INTENTS.filter((i) => i.slot).map((i) => i.label);
  const fingerprints = ranked.map(({ person, spend }) => {
    const ss = perPerson.get(person.email) ?? [];
    const mixMap = new Map<string, number>();
    for (const s of ss) { const k = s.intent ? (SLOTTED.includes(s.intent) ? s.intent : "other") : "unlabeled"; mixMap.set(k, (mixMap.get(k) ?? 0) + s.cost_usd); }
    const mix = [...SLOTTED, "other", "unlabeled"].map((k) => ({ label: k, share: spend ? (mixMap.get(k) ?? 0) / spend : 0, color: k === "other" ? "var(--mm-other)" : k === "unlabeled" ? "var(--mm-unlabeled)" : intentColor(k) }));
    const hours = Array(24).fill(0) as number[];
    for (const s of ss) hours[new Date(s.started_at).getHours()] += s.cost_usd;
    const hmax = Math.max(...hours, 1e-9);
    return { person, spend, mix, hours: hours.map((h) => h / hmax) };
  });

  // ---- intent mix over time
  const seriesKeys = [...SLOTTED, "other", "unlabeled"];
  const iot: Series[] = seriesKeys.map((k) => ({ key: k, name: k === "other" ? "Other intents" : k === "unlabeled" ? "Unlabeled" : intentName(k), color: k === "other" ? "var(--mm-other)" : k === "unlabeled" ? "var(--mm-unlabeled)" : intentColor(k), values: bs.map(() => 0) }));
  for (const s of cur) { const k = s.intent ? (SLOTTED.includes(s.intent) ? s.intent : "other") : "unlabeled"; iot[seriesKeys.indexOf(k)].values[bucketIndex(bs, s.started_at)] += s.cost_usd; }
  const intentOverTime = { buckets: bs, series: iot };

  // ---- session shapes (an all-pairs chart: three colored intents, the rest neutral)
  const colored = intent.filter((i) => i.key !== "unlabeled" && SLOTTED.includes(i.key)).slice(0, 3).map((i) => i.key);
  const shapeSrc = cur.filter((s) => s.active_ms > 0 && s.cost_usd > 0.01);
  const step = Math.ceil(shapeSrc.length / 700);
  const sampled = step > 1 ? shapeSrc.filter((_, i) => i % step === 0) : shapeSrc;
  const topCost = [...shapeSrc].sort((a, b) => b.cost_usd - a.cost_usd).slice(0, 3).map((s) => s.session_id);
  const topActive = [...shapeSrc].sort((a, b) => b.active_ms - a.active_ms).slice(0, 2).map((s) => s.session_id);
  const merged = new Map(sampled.map((s) => [s.session_id, s]));
  for (const id of [...topCost, ...topActive]) { const s = shapeSrc.find((x) => x.session_id === id); if (s) merged.set(id, s); }
  const shapes = { points: [...merged.values()].map((s) => ({ id: s.session_id, activeMin: s.active_ms / 6e4, cost: s.cost_usd, intent: s.intent, label: s.label, harness: s.harness, labelIt: topCost.includes(s.session_id) || topActive.includes(s.session_id) })), colored };

  // ---- work relatedness
  const workOrder = ["work", "personal", "unattributed", "unlabeled"];
  const wm = by(cur, (s) => s.work_relatedness ?? "unlabeled");
  const work = { slices: workOrder.filter((k) => wm.has(k)).map((k) => { const arr = wm.get(k)!; const conf = arr.filter((s) => s.work_confidence != null); const c = sum(arr, (s) => s.cost_usd); return { key: k, name: k[0].toUpperCase() + k.slice(1), cost: c, share: total ? c / total : 0, sessions: arr.length, confidence: conf.length ? sum(conf, (s) => s.work_confidence!) / conf.length : null }; }), labeledShare: total ? sum(labeled, (s) => s.cost_usd) / total : 0 };

  // ---- topic drift
  const topicCost = (ss: SessionRecord[]) => { const m = new Map<string, number>(); for (const s of ss) for (const t of s.topics) m.set(t, (m.get(t) ?? 0) + s.cost_usd / s.topics.length); return m; };
  const tNow = topicCost(cur), tPrev = topicCost(prev);
  const topicRows = [...new Set([...tNow.keys(), ...tPrev.keys()])].map((t) => ({ topic: t, now: tNow.get(t) ?? 0, prev: tPrev.get(t) ?? 0, delta: (tNow.get(t) ?? 0) - (tPrev.get(t) ?? 0) }));
  const topics = { gaining: topicRows.filter((r) => r.delta > 0).sort((a, b) => b.delta - a.delta).slice(0, 6), fading: topicRows.filter((r) => r.delta < 0).sort((a, b) => a.delta - b.delta).slice(0, 6) };

  // ---- autonomy: tool calls per human turn
  const aVals = bs.map(() => ({ tools: 0, turns: 0 }));
  for (const s of cur) { const i = bucketIndex(bs, s.started_at); aVals[i].tools += s.tool_calls; aVals[i].turns += s.human_turns; }
  const autonomy = { buckets: bs, values: aVals.map((v) => (v.turns ? v.tools / v.turns : 0)), current: prompts ? sum(cur, (s) => s.tool_calls) / prompts : 0, prev: prevPrompts ? sum(prev, (s) => s.tool_calls) / prevPrompts : 0 };

  // ---- roster (org tier only: usage_days)
  const roster = [...udByPerson.entries()].map(([email, rows]) => {
    const acc = sum(rows, (u) => u.tool_accepts), rej = sum(rows, (u) => u.tool_rejects);
    return { person: personByEmail.get(email) ?? { email, name: email, team: "—", role: "eng" as const }, sources: [...new Set(rows.map((u) => u.source))].sort(), daysActive: new Set(rows.map((u) => u.day)).size, requests: sum(rows, (u) => u.requests), tokens: sum(rows, (u) => u.input_tokens + u.output_tokens + u.cache_read_tokens + u.cache_write_tokens), vendorUsd: sum(rows, (u) => u.cost_usd), acceptRate: acc + rej ? acc / (acc + rej) : null, tabsAccepted: sum(rows, (u) => u.tabs_accepted), commits: sum(rows, (u) => u.commits), linesAdded: sum(rows, (u) => u.lines_added) };
  }).sort((a, b) => b.daysActive - a.daysActive || b.vendorUsd - a.vendorUsd);

  // ---- coverage counts per tap
  const coverage = ds.coverage.map((c) => {
    if (c.writes === "usage_days") { const rows = udCur.filter((u) => u.source === c.id); return { id: c.id, sessions: sum(rows, (u) => u.sessions), cost: sum(rows, (u) => u.cost_usd), labeled: 0, users: new Set(rows.map((u) => u.user_email)).size, lastAt: rows.map((u) => u.day).sort().pop() ?? null, rows: rows.length }; }
    const ss = cur.filter((s) => s.source === c.id);
    return { id: c.id, sessions: ss.length, cost: sum(ss, (s) => s.cost_usd), labeled: ss.filter((s) => s.intent).length, users: new Set(ss.map((s) => s.user_email)).size, lastAt: ss[0]?.started_at ?? null, rows: ss.length };
  });

  // ---- privacy receipt
  // record size is the serialized record itself — labels and numbers only — so the receipt reports what the store actually holds
  const storeBytes = sum(all, (s) => JSON.stringify(s).length);
  const agentMap = new Map<string, Stats["agents"][number] & { emails: Set<string> }>();
  for (const s of cur) {
    if (s.source === "claude-code-otel" || !s.source.endsWith("-local")) continue; // the OTel tap and org pollers are not an agent reading files
    const k = `${s.agent_version ?? ""}|${s.profile_version ?? ""}`;
    const a = agentMap.get(k) ?? { agentVersion: s.agent_version ?? null, profile: s.profile_version ?? null, sessions: 0, people: 0, lastAt: s.started_at, emails: new Set<string>() };
    a.sessions += 1; if (s.user_email) a.emails.add(s.user_email.toLowerCase()); if (s.started_at > a.lastAt) a.lastAt = s.started_at;
    agentMap.set(k, a);
  }
  const agents = [...agentMap.values()].map(({ emails, ...a }) => ({ ...a, people: emails.size })).sort((a, b) => (b.profile ?? -1) - (a.profile ?? -1) || (b.agentVersion ?? "").localeCompare(a.agentVersion ?? ""));
  const profileCurrent = agents.reduce<number | null>((m, a) => (a.profile != null && (m == null || a.profile > m) ? a.profile : m), null);
  const privacy = { avgRecordBytes: all.length ? storeBytes / all.length : 0, storeBytes, sessionsTotal: all.length, corrections: ds.corrections.length };

  // ---- this week in AI (template bullets; the NLQ backend will write the prose)
  const prevIntent = new Map(slices(prev, (s) => s.intent ?? "unlabeled", (k) => k, () => "", prevTotal).map((s) => [s.key, s.cost]));
  const movers = intent.filter((i) => i.key !== "unlabeled").map((i) => ({ ...i, delta: i.cost - (prevIntent.get(i.key) ?? 0) })).sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  const mover = movers[0];
  const sortedCosts = cur.map((s) => s.cost_usd).sort((a, b) => a - b);
  const median = sortedCosts.length ? sortedCosts[Math.floor(sortedCosts.length / 2)] : 0;
  const biggest = [...cur].sort((a, b) => b.cost_usd - a.cost_usd)[0];
  const firstModel = new Map<string, string>();
  for (const s of [...all].reverse()) for (const m of Object.keys(s.models)) if (!firstModel.has(m)) firstModel.set(m, s.started_at);
  const newModels = [...firstModel.entries()].filter(([, t]) => new Date(t) >= sevenAgo).map(([m]) => m);
  const week: Stats["week"] = [
    mover ? { kind: "Biggest mover", text: `${mover.name} ${mover.delta >= 0 ? "up" : "down"} ${fmtK(Math.abs(mover.delta))} vs the prior ${period.days} days (${fmtK(mover.cost)} this period).` } : { kind: "Biggest mover", text: "No labeled spend yet." },
    biggest ? { kind: "Anomaly", text: `One ${biggest.harness === "claude-code" ? "Claude Code" : biggest.harness} session cost ${fmtK(biggest.cost_usd)}, ${Math.round(biggest.cost_usd / Math.max(median, 0.01))}× the median session; labeled “${biggest.label ?? "unlabeled"}”.` } : { kind: "Anomaly", text: "—" },
    { kind: "New this week", text: newModels.length ? `First use of ${newModels.map(shortM).join(", ")} appeared in the last 7 days.` : `No new models or tools appeared; ${ds.org.tools.length} tools in use.` },
    { kind: "Dormant seats", text: quiet.length ? `${quiet.length} covered ${quiet.length === 1 ? "person has" : "people have"} been quiet 14+ days: about ${fmtK(adoption.dormantUsd)}/mo of seats idle.` : "Nobody has gone quiet for 14+ days." },
    { kind: "Cache savings", text: `Prompt caching saved ${fmtK(savedUsd)} against full-price input; ${Math.round(cache.hitRatio * 100)}% of tokens were cache reads.` },
  ];

  const thinking = thinkingReport(cur, { splitAt: new Date((period.from.getTime() + period.to.getTime()) / 2).toISOString() });
  const stats: Stats = { period, sessions: cur, receipt, daily, kpis, dollar, burn, thinking, cache, reconciliation, adoption, profiles, concentration, fingerprints, intentOverTime, shapes, work, topics, autonomy, roster, coverage, privacy, agents, profileCurrent, week };
  return ds.viewer?.scope === "self" ? redactToSelf(stats, ds.viewer.email) : stats;
}

/**
 * A member of a company org sees the org's aggregates but nobody else's rows (lib/dashboard/access.ts):
 * every person-keyed list keeps only their own entry, and the period's session list is theirs. The
 * shares and totals were computed over everyone first, so "top decile holds 40%" still reads true.
 */
function redactToSelf(st: Stats, email: string | null): Stats {
  const me = (email ?? "").toLowerCase();
  const mine = (e: string | null | undefined) => !!e && e.toLowerCase() === me;
  return {
    ...st,
    sessions: st.sessions.filter((s) => mine(s.user_email)),
    reconciliation: { ...st.reconciliation, rows: st.reconciliation.rows.filter((r) => mine(r.email)) },
    adoption: { ...st.adoption, newPeople: st.adoption.newPeople.filter((p) => mine(p.email)), quiet: st.adoption.quiet.filter((q) => mine(q.person.email)) },
    profiles: st.profiles.filter((p) => mine(p.person.email)),
    concentration: { ...st.concentration, ranked: st.concentration.ranked.filter((r) => mine(r.person.email)), second: null },
    fingerprints: st.fingerprints.filter((f) => mine(f.person.email)),
    roster: st.roster.filter((r) => mine(r.person.email)),
    // shapes, topics, intent mix, cache, burn, thinking: org aggregates keyed by session or label, never by person — kept.
  };
}

/** Cross-tool timeline for one person: one band per tool, per-day intensity, each band labeled with the table it came from. */
export interface TimelineBand { harness: string; table: "usage_days" | "sessions"; source: string; days: { key: string; value: number; sessions: number }[]; max: number }
export function timelineFor(ds: Dataset, period: Period, email: string): TimelineBand[] {
  const days: string[] = [];
  for (let d = new Date(period.from); d <= period.to; d.setDate(d.getDate() + 1)) days.push(dayKey(d));
  const bands: TimelineBand[] = [];
  const ud = ds.usageDays.filter((u) => u.user_email === email && days.includes(u.day));
  for (const source of [...new Set(ud.map((u) => u.source))].sort()) {
    const rows = ud.filter((u) => u.source === source);
    const m = new Map(rows.map((u) => [u.day, u]));
    const vals = days.map((k) => ({ key: k, value: m.get(k)?.requests ?? 0, sessions: m.get(k)?.sessions ?? 0 }));
    bands.push({ harness: rows[0].harness, table: "usage_days", source, days: vals, max: Math.max(...vals.map((v) => v.value), 1) });
  }
  const covered = new Set(bands.map((b) => b.harness));
  const ss = ds.sessions.filter((s) => s.user_email === email && inRange(s, period.from, period.to) && !covered.has(s.harness));
  for (const harness of [...new Set(ss.map((s) => s.harness))].sort()) {
    const m = new Map<string, { value: number; sessions: number }>();
    for (const s of ss.filter((x) => x.harness === harness)) { const k = dayKey(new Date(s.started_at)); const c = m.get(k) ?? { value: 0, sessions: 0 }; c.value += s.api_requests; c.sessions++; m.set(k, c); }
    const vals = days.map((k) => ({ key: k, value: m.get(k)?.value ?? 0, sessions: m.get(k)?.sessions ?? 0 }));
    bands.push({ harness, table: "sessions", source: ss.find((s) => s.harness === harness)!.source, days: vals, max: Math.max(...vals.map((v) => v.value), 1) });
  }
  return bands;
}
