/**
 * The card vocabulary. Every view in the Ledger — the answer screens, the templates, anything the
 * builder assembles — is a list of card ids from LIBRARY, each rendered in one of ten shapes. A card
 * is a pure function of the period's Facts; it returns null when the data cannot honestly answer it,
 * and the board simply leaves it out. Adding a metric means adding one entry here, not a component.
 */
import { fmtBytes, fmtDate, fmtHrs, fmtNum, fmtUsd, DOW, initials } from "@/lib/dashboard/format";
import { harnessName, intentColor, intentName } from "@/lib/dashboard/taxonomy";
import { shortModel } from "@/lib/dashboard/pricing";
import type { SessionRecord } from "@/lib/dashboard/types";
import type { Dimension } from "@metermark/core/dimensions";
import { KINDS, perBucket, outcomesOf, type Basis, type Facts, type MeFacts } from "./facts";

export type Shape = "verdict" | "figure" | "trend" | "split" | "roster" | "receipt" | "habits" | "grid" | "note" | "stored" | "records";
export type Span = 4 | 5 | 6 | 7 | 8 | 12;
export type Fill = "ink" | "accent" | null;
export type ChartFmt = "int" | "usd" | "pct" | "min" | "tokens";

export type Chart =
  | { kind: "columns"; values: number[]; labels: string[]; fmt: ChartFmt }
  | { kind: "dual"; a: number[]; b: number[]; labels: string[]; aName: string; bName: string };

/** Where a row click goes. The renderer maps these onto the router. */
export type Action = { kind: "session"; id: string } | { kind: "person"; email: string } | { kind: "sessions"; filter: Record<string, string> };

interface Base { title: string; sub?: string; foot2?: string; fill?: Fill }
export type CardBody =
  | { shape: "figure"; value: string; delta?: string; good?: boolean | null; foot?: string }
  | { shape: "trend"; chart: Chart }
  | { shape: "split"; rows: { name: string; n: string; w: number; color: string; note?: string }[] }
  | { shape: "roster"; rows: { name: string; sub?: string; v: string; w: number; ini?: string; tone?: "warn" | "faint"; action?: Action }[]; bar?: "accent" | "warn" }
  | { shape: "receipt"; rows: { name: string; v: string; color?: string }[]; totalLabel: string; total: string }
  | { shape: "habits"; rows: { name: string; me: number; med: number; flaw: boolean }[]; cohort: string }
  | { shape: "grid"; rows: { label: string; cells: number[] }[] }
  | { shape: "note"; body: string[] }
  | { shape: "stored"; rows: { ok: boolean; text: string }[] }
  | { shape: "records"; rows: { id: string; when: string; label: string; intent: string; color: string; v: string }[] };
export type Card = Base & CardBody;

export interface Ctx { f: Facts; basis: Basis; me: MeFacts | null; /** true when an admin is looking at someone else's week */ other: boolean }
export interface CardDef { id: string; title: string; shape: Exclude<Shape, "verdict">; span: Span; tags: string[]; group: string; build: (c: Ctx) => Card | null }
type BodyOf<S> = Extract<CardBody, { shape: S }>;
/** What a card's build returns: its shape's fields without `shape`, which the entry already names. */
type Out<S> = (Base & Omit<BodyOf<S>, "shape">) | null;
function card<S extends Exclude<Shape, "verdict">>(d: Omit<CardDef, "shape" | "build"> & { shape: S; build: (c: Ctx) => NoInfer<Out<S>> }): CardDef {
  return { ...d, build: (c) => { const o = d.build(c); return o ? ({ ...o, shape: d.shape } as unknown as Card) : null; } };
}

// ---------- shared formatting ----------
export const pct = (x: number) => `${Math.round(x * 100)}%`;
const usd0 = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
const pts = (x: number) => `${x >= 0 ? "+" : "−"}${Math.abs(x * 100).toFixed(0)} pts`;
const signed = (x: number, fmt: (n: number) => string) => `${x >= 0 ? "+" : "−"}${fmt(Math.abs(x))}`;
export function change(now: number, was: number, lowerIsBetter = false): { text: string; good: boolean | null } {
  if (!was || !isFinite(now / was)) return { text: now ? "new this period" : "", good: null };
  const r = now / was - 1;
  if (Math.abs(r) < 0.01) return { text: "flat on the prior period", good: null };
  return { text: `${r > 0 ? "↑" : "↓"} ${Math.abs(Math.round(r * 100))}% on the prior period`, good: lowerIsBetter ? r < 0 : r > 0 };
}
export const whenLabel = (iso: string) => `${fmtDate(iso)} ${new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false })}`;
export const periodWord = (days: number) => (days === 7 ? "week" : days === 30 ? "month" : "quarter");
export const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** A session's figure in the chosen basis: dollars, or a share of the monthly seat it ran on. */
export function sessionValue(s: SessionRecord, f: Facts, basis: Basis): string {
  if (s.cost_basis === "unpriced") return "—";
  const seat = basis === "plan" ? f.seat?.perSeat.get(s.harness) : undefined;
  if (seat && !["api-key", "bedrock", "vertex", "foundry"].includes(s.auth_mode)) return `${((s.cost_usd / seat) * 100).toFixed(1)}%`;
  return fmtUsd(s.cost_usd, { cents: s.cost_usd < 1000 });
}
export function recordRows(ss: SessionRecord[], f: Facts, basis: Basis, n: number): Extract<CardBody, { shape: "records" }>["rows"] {
  return ss.slice(0, n).map((s) => ({ id: s.session_id, when: whenLabel(s.started_at), label: s.label ?? "Unlabeled · not classified yet", intent: intentName(s.intent), color: intentColor(s.intent), v: sessionValue(s, f, basis) }));
}
const topBy = <T,>(xs: T[], v: (x: T) => number) => Math.max(1e-9, ...xs.map(v));
/** The foot a card that counts outcomes carries while some agents are older than the ones that count non-git kinds. */
export const countedNote = (f: Facts): string | undefined => (f.outcomes.counted < 0.995 ? `Non-git kinds come from agents v0.2 and later — ${pct(f.outcomes.counted)} of this period's sessions so far.` : undefined);
/** Eight kinds as roster rows, largest first. */
function kindRows(byKind: Record<string, number>): { name: string; sub: string; v: string; w: number }[] {
  const rows = KINDS.map((k) => ({ name: k.name, sub: k.where, n: byKind[k.key] ?? 0 })).filter((r) => r.n > 0).sort((a, b) => b.n - a.n);
  const top = Math.max(1, ...rows.map((r) => r.n));
  return rows.map((r) => ({ name: r.name, sub: r.sub, v: fmtNum(r.n), w: r.n / top }));
}
const bucketLabels = (f: Facts) => { const n = f.buckets.length; return f.buckets.map((b, i) => (i === 0 || i === n - 1 || (n > 8 && i === Math.floor(n / 2)) || n <= 8 ? b.label : "")); };

const STORED: { ok: boolean; text: string }[] = [
  { ok: true, text: "When each session ran, how long, and how many turns" },
  { ok: true, text: "Tool, model, tokens and list-equivalent cost" },
  { ok: true, text: "Repo, branch, project, and the file types touched" },
  { ok: true, text: "An eight-word label, up to six topic tags, and one intent" },
  { ok: true, text: "What came out in git: commits, pushes, PRs, lines changed" },
  { ok: false, text: "Prompts, replies, tool output, diffs — never" },
  { ok: false, text: "Names, emails, secrets or URLs inside a label — never" },
];

// ---------- the library ----------
export const LIBRARY: CardDef[] = [
  // ---- the org, in one line each
  card({ id: "org.sentence", title: "The period in a sentence", shape: "note", span: 12, group: "Summary", tags: ["summary", "exec", "week", "staff", "meeting", "sentence", "overview", "one-pager"], build: ({ f, basis }) => {
    const { st, outcomes: o, seat } = f;
    const quiet = st.adoption.quiet.length;
    const money = basis === "plan" && seat ? `on ${usd0(seat.real)} of money actually paid — ${pct(seat.use)} of what the seats cost in API-equivalent work` : `for ${fmtUsd(st.receipt.total)} of list-equivalent AI work${o.per != null ? ` — ${fmtUsd(o.per, { cents: true })} a finished thing` : ""}`;
    return { title: `This ${periodWord(st.period.days)}, in a sentence`, fill: "ink", body: [
      `${f.active.size} of ${f.covered} people ran ${fmtNum(st.receipt.sessions)} sessions and finished ${fmtNum(o.total)} things${o.nonGit ? ` — ${fmtNum(o.git)} in git, ${fmtNum(o.nonGit)} written, analysed, reviewed or decided —` : ""} ${money}. ${quiet ? `${quiet} ${quiet === 1 ? "person has" : "people have"} been quiet for two weeks or more — the one thing here to act on.` : "Nobody has gone quiet for two weeks."}`,
    ], foot2: "Activity and cost. Whether the work was good is not measured." };
  } }),
  card({ id: "org.spend", title: "What it cost", shape: "figure", span: 4, group: "Summary", tags: ["cost", "spend", "money", "dollars", "budget", "plan"], build: ({ f, basis }) => {
    const { st, seat } = f;
    if (basis === "plan" && seat) return { title: "Plan use", value: pct(seat.use), delta: `on ${usd0(seat.cost)} of seats`, good: seat.use >= 1, foot: `${usd0(seat.real)} of real money: seats plus ${usd0(seat.metered)} metered` };
    const d = change(st.receipt.total, st.receipt.prevTotal, true);
    return { title: "What it cost", value: fmtUsd(st.receipt.total), delta: d.text, good: null, foot: seat ? `list-equivalent; ${usd0(seat.real)} actually paid` : "list-equivalent, not an invoice" };
  } }),
  card({ id: "org.outcomes", title: "What shipped", shape: "figure", span: 4, group: "Summary", tags: ["shipped", "outcomes", "output", "commits", "prs", "delivered"], build: ({ f }) => {
    const o = f.outcomes, d = change(o.total, o.prevTotal);
    const top = KINDS.filter((k) => !k.git && (o.byKind[k.key] ?? 0) > 0).sort((a, b) => (o.byKind[b.key] ?? 0) - (o.byKind[a.key] ?? 0)).slice(0, 2).map((k) => `${fmtNum(o.byKind[k.key])} ${k.name.split(" ")[0].toLowerCase()}`);
    return { title: "What was finished", value: fmtNum(o.total), delta: d.text, good: d.good, foot: [`${fmtNum(o.commits)} commits`, `${fmtNum(o.prs)} PRs`, ...top].join(" · "), foot2: countedNote(f) };
  } }),
  card({ id: "org.perOutcome", title: "Cost per outcome", shape: "figure", span: 4, group: "Summary", tags: ["cost", "efficiency", "per", "outcome", "unit"], build: ({ f }) => {
    const o = f.outcomes; if (o.per == null) return null;
    const d = o.prevPer != null ? change(o.per, o.prevPer, true) : { text: "", good: null };
    return { title: "Cost per outcome", value: fmtUsd(o.per, { cents: true }), delta: d.text, good: d.good, foot: o.perGit != null && o.nonGit ? `${fmtUsd(o.perGit, { cents: true })} if you counted only commits and PRs` : "list-equivalent spend over everything finished", foot2: countedNote(f) };
  } }),
  card({ id: "org.active", title: "People active", shape: "figure", span: 4, group: "Summary", tags: ["people", "adoption", "active", "users", "team"], build: ({ f }) => {
    const d = f.active.size - f.prevActive;
    return { title: "People active", value: `${f.active.size} / ${f.covered}`, delta: d ? `${d > 0 ? "↑" : "↓"} ${Math.abs(d)} on the prior period` : "same as the prior period", good: d > 0 ? true : d < 0 ? false : null, foot: `${f.bands[0].people.length} use it on most working days` };
  } }),
  card({ id: "org.needHelp", title: "Who needs help", shape: "figure", span: 4, group: "Summary", tags: ["help", "stalled", "quiet", "dormant", "risk", "seats"], build: ({ f }) => {
    const q = f.st.adoption;
    return { title: "Who needs help", value: String(q.quiet.length), delta: q.dormantUsd ? `${usd0(q.dormantUsd)} / mo of seats` : "", good: q.quiet.length ? false : true, foot: "quiet 14+ days" };
  } }),
  card({ id: "org.hours", title: "Agent work", shape: "figure", span: 4, group: "Summary", tags: ["hours", "time", "agent", "work", "leverage"], build: ({ f }) => {
    const k = f.st.kpis.human, d = change(k.minutesPerPrompt, k.prevMinutesPerPrompt);
    return { title: "Agent work", value: fmtHrs(k.activeMs), delta: `${k.minutesPerPrompt.toFixed(1)} min a prompt`, good: d.good, foot: `${fmtNum(k.prompts)} prompts · ${d.text || "no prior period"}` };
  } }),

  // ---- adoption
  card({ id: "adoption.depth", title: "How deeply people use it", shape: "split", span: 6, group: "Adoption", tags: ["adoption", "depth", "usage", "bands", "people", "healthy"], build: ({ f }) => {
    const total = Math.max(1, f.bands.reduce((a, b) => a + b.people.length, 0));
    const colors = ["var(--accent)", "var(--accent-60)", "var(--accent-30)", "var(--quiet)"];
    return { title: "How deeply people use it", sub: "Four bands by active days, not a single number. Moving one person up a band is the job.", rows: f.bands.map((b, i) => ({ name: b.name, n: String(b.people.length), w: b.people.length / total, color: colors[i], note: b.note })) };
  } }),
  card({ id: "adoption.new", title: "New this period", shape: "split", span: 6, group: "Adoption", tags: ["adoption", "new", "onboarding", "people", "newcomers"], build: ({ f }) => {
    const ps = f.st.adoption.newPeople.slice(0, 5);
    if (!ps.length) return null;
    const rows = ps.map((p) => { const ss = f.st.sessions.filter((s) => s.user_email?.toLowerCase() === p.email.toLowerCase()); return { p, n: ss.length, out: ss.reduce((a, s) => a + outcomesOf(s), 0) }; });
    const top = topBy(rows, (r) => r.n);
    return { title: `New in the last 30 days`, sub: `${f.st.adoption.newPeople.length} ${f.st.adoption.newPeople.length === 1 ? "person" : "people"} ran a first session. Their first month decides whether they stay.`, fill: "ink",
      rows: rows.map((r) => ({ name: `${r.p.name} · ${r.p.team}`, n: String(r.n), w: r.n / top, color: "var(--sulfur)", note: `${r.n} sessions this period · ${r.out} finished` })) };
  } }),
  card({ id: "adoption.stalled", title: "Who has stalled", shape: "roster", span: 12, group: "Adoption", tags: ["stalled", "quiet", "dormant", "seats", "adoption", "help", "release"], build: ({ f }) => {
    const q = f.st.adoption.quiet; if (!q.length) return null;
    const top = topBy(q, (x) => x.days);
    return { title: "Who has stalled", sub: "Quiet 14 days or more. Reach out, or release the seat.", bar: "warn" as const, rows: q.slice(0, 8).map((x) => ({ name: x.person.name, ini: initials(x.person.name), sub: `${x.person.team} · last seen ${fmtDate(x.lastSeen)}`, v: x.seatUsd ? `${usd0(x.seatUsd)} / mo` : `${x.days} days`, w: x.days / top, action: { kind: "person", email: x.person.email } })),
      foot2: `${q.length} ${q.length === 1 ? "person" : "people"} · 14+ days quiet${f.st.adoption.dormantUsd ? ` · about ${usd0(f.st.adoption.dormantUsd)} / mo of seats, averaged per covered person` : ""}` };
  } }),
  card({ id: "adoption.weekly", title: "Weekly active people", shape: "trend", span: 6, group: "Adoption", tags: ["adoption", "active", "weekly", "trend", "people"], build: ({ f }) => {
    const w = f.st.adoption.weekly; if (w.length < 2) return null;
    return { title: "Weekly active people", sub: "Distinct people with at least one session each week.", chart: { kind: "columns" as const, values: w.map((x) => x.users), labels: w.map((x, i) => (i === 0 || i === w.length - 1 ? x.t.toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "")), fmt: "int" as const } };
  } }),
  card({ id: "adoption.leverage", title: "Who to learn from", shape: "roster", span: 12, group: "Adoption", tags: ["leverage", "learn", "best", "people", "coaching", "top", "champions"], build: ({ f }) => {
    const ps = f.st.profiles.filter((p) => p.sessions >= 3).slice(0, 6); if (!ps.length) return null;
    const top = topBy(ps, (p) => p.minutesPerPrompt);
    return { title: "Who to learn from", sub: "Most agent work per prompt, among people with enough sessions to judge. Ranked on metadata; labels never decide a ranking.", rows: ps.map((p) => ({ name: p.person.name, ini: initials(p.person.name), sub: `${p.person.team} · ${p.commits + p.prs} commits and PRs · mostly ${intentName(p.topIntent).toLowerCase()}`, v: `${p.minutesPerPrompt.toFixed(1)} min`, w: p.minutesPerPrompt / top, action: { kind: "person", email: p.person.email } })), foot2: "Minutes of agent work per prompt: how much each ask carries." };
  } }),
  card({ id: "adoption.concentration", title: "How concentrated the spend is", shape: "figure", span: 5, group: "Adoption", tags: ["concentration", "spend", "people", "share", "top"], build: ({ f }) => {
    const c = f.st.concentration; if (c.ranked.length < 3 || f.ds.viewer?.scope === "self") return null;
    return { title: "How concentrated the spend is", value: pct(c.topDecileShare), delta: `held by the top ${c.topDecile} ${c.topDecile === 1 ? "person" : "people"}`, good: null, foot: `the top three hold ${pct(c.top3Share)} of list-equivalent spend` };
  } }),

  // ---- cost
  card({ id: "cost.tier", title: "Where a dollar goes", shape: "split", span: 5, group: "Cost", tags: ["cost", "model", "tier", "frontier", "dollar", "spend"], build: ({ f, basis }) => {
    const t = f.st.dollar.tier.filter((x) => x.share > 0); if (!t.length) return null;
    const colors: Record<string, string> = { frontier: "var(--accent-deep)", mid: "var(--accent)", small: "var(--accent-40)", unpriced: "var(--quiet)" };
    const top = topBy(t, (x) => x.share);
    return { title: basis === "plan" ? "Where the work goes" : "Where a dollar goes", sub: "By model tier, from each model's list input price.", rows: t.map((x) => ({ name: x.name, n: pct(x.share), w: x.share / top, color: colors[x.key] ?? "var(--accent)", note: `${fmtNum(x.sessions)} sessions` })), foot2: t.some((x) => x.key === "unpriced") ? "Unpriced models carry no token accounting; the vendor's admin API holds those dollars." : undefined };
  } }),
  card({ id: "cost.teams", title: "Teams by outcomes per dollar", shape: "roster", span: 7, group: "Cost", tags: ["teams", "cost", "outcomes", "efficiency", "ranking", "per"], build: ({ f }) => {
    const t = f.teams.filter((x) => x.per100 != null); if (t.length < 2) return null;
    const top = topBy(t, (x) => x.per100 ?? 0);
    return { title: "Teams by outcomes per dollar", sub: "Finished outcomes of every kind per $100 of list-equivalent work. Metadata only — labels never decide a ranking.", rows: t.map((x) => ({ name: x.team, sub: `${x.people} ${x.people === 1 ? "person" : "people"} · ${fmtUsd(x.spend)} · mostly ${intentName(x.topIntent).toLowerCase()}`, v: (x.per100 ?? 0).toFixed(1), w: (x.per100 ?? 0) / top })),
      foot2: countedNote(f) ?? "Specs, analyses, reviews and decisions count alongside commits; a one-line commit and a roadmap spec still count one each." };
  } }),
  card({ id: "cost.receipt", title: "The period, itemized", shape: "receipt", span: 5, group: "Cost", tags: ["receipt", "itemized", "cost", "intent", "spend", "breakdown"], build: ({ f, basis }) => {
    const r = f.st.receipt; if (!r.sessions) return null;
    const plan = basis === "plan" && f.seat;
    const val = (cost: number) => (plan ? pct(cost / f.seat!.cost) : fmtUsd(cost, { cents: true }));
    const top = r.items.slice(0, 5), rest = r.items.slice(5).reduce((a, x) => a + x.cost, 0);
    const rows = [...top.map((x) => ({ name: x.name, v: val(x.cost), color: x.color })), ...(rest ? [{ name: "Everything else", v: val(rest), color: "var(--mm-other)" }] : []), ...(r.personal.cost ? [{ name: "Personal", v: val(r.personal.cost), color: "var(--quiet)" }] : []), ...(r.unlabeled.cost ? [{ name: "Unlabeled", v: val(r.unlabeled.cost), color: "var(--mm-unlabeled)" }] : [])];
    return { title: plan ? "Plan use by kind of work" : `The ${periodWord(f.st.period.days)}, itemized`, sub: plan ? "Each intent's share of what the seats cost. 100% is break-even." : "Every dollar by kind of work.", rows, totalLabel: plan ? "Of seat cost" : "Total", total: plan ? pct(r.total / f.seat!.cost) : fmtUsd(r.total, { cents: true }),
      foot2: `${pct(r.total ? r.basis.list / r.total : 0)} list-equivalent, ${pct(r.total ? r.basis.partial / r.total : 0)} partial${r.basis.unpricedSessions ? `; ${r.basis.unpricedSessions} unpriced sessions` : ""}. Vendor-reported dollars live in the org tap.` };
  } }),
  card({ id: "cost.cache", title: "What caching gave back", shape: "figure", span: 7, group: "Cost", tags: ["cache", "caching", "savings", "tokens", "cost", "efficiency"], build: ({ f, basis }) => {
    const c = f.st.cache; if (!c.readTokens) return null;
    const plan = basis === "plan" && f.seat;
    return { title: plan ? "What caching avoided" : "What caching gave back", value: plan ? `+${Math.round((c.savedUsd / f.seat!.cost) * 100)} pts` : fmtUsd(c.savedUsd), delta: `${pct(c.hitRatio)} hit ratio`, good: true,
      foot: `${fmtNum(c.readTokens)} cached tokens re-read for ${fmtUsd(c.readCostUsd)} instead of ${fmtUsd(c.readCostUsd + c.savedUsd)} at the fresh-input rate`,
      foot2: c.wasted5mUsd > 0.5 ? `${fmtUsd(c.wasted5mUsd)} of five-minute cache writes expired unread across ${fmtNum(c.wastedSessions)} one-shot sessions.` : plan ? "Headroom under the plan, not money back." : undefined };
  } }),
  card({ id: "cost.seats", title: "Seats and plans", shape: "roster", span: 12, group: "Cost", tags: ["seats", "plans", "subscription", "licenses", "cost", "plan"], build: ({ f }) => {
    const s = f.seat; if (!s) return null;
    return { title: "Seats and plans", sub: `${s.plans.reduce((a, p) => a + p.seats, 0)} seats from ${f.ds.seats?.source === "demo" ? "the demo org" : f.ds.seats?.source ?? "your seat config"}. Plan use is what the work would have cost metered, over what the seats cost.`, rows: [
      ...s.plans.map((p) => ({ name: `${p.plan} · ${harnessName(p.harness)}`, sub: `${p.seats} seats · ${usd0(p.perSeat)}/seat/mo · ${fmtUsd(p.equiv)} API-equivalent this period`, v: pct(p.use), w: Math.min(1, p.use / 4) })),
      ...(s.metered ? [{ name: "Metered keys", sub: "api-key, Bedrock or Vertex sessions — real money, billed per token", v: fmtUsd(s.metered), w: 1, tone: "warn" as const }] : []),
    ], foot2: "100% is break-even. Not a rate-limit reading — no vendor exposes how much of a subscription's capacity has been used." };
  } }),
  card({ id: "cost.trend", title: "Spend against outcomes", shape: "trend", span: 7, group: "Cost", tags: ["cost", "spend", "trend", "outcomes", "over", "time"], build: ({ f, basis }) => {
    const ss = f.st.sessions; if (!ss.length) return null;
    const a = perBucket(f, ss, (s) => s.cost_usd), b = perBucket(f, ss, outcomesOf);
    return { title: basis === "plan" ? "Work and output over time" : "Spend against outcomes", sub: "List-equivalent dollars as the area, finished outcomes of every kind as the dashed line.", chart: { kind: "dual" as const, a, b, labels: bucketLabels(f), aName: "Spend", bName: "Outcomes" } };
  } }),
  card({ id: "cost.projects", title: "Projects by spend", shape: "roster", span: 12, group: "Cost", tags: ["projects", "repos", "cost", "spend", "where"], build: ({ f }) => {
    const p = f.st.dollar.project.slice(0, 8); if (!p.length) return null;
    const top = topBy(p, (x) => x.cost);
    return { title: "Projects by spend", sub: "List-equivalent spend per mapped project.", rows: p.map((x) => ({ name: x.name, sub: `${fmtNum(x.sessions)} sessions · ${pct(x.share)} of spend`, v: fmtUsd(x.cost), w: x.cost / top, action: { kind: "sessions", filter: { project: x.key } } })) };
  } }),
  card({ id: "cost.vendor", title: "Spend by vendor", shape: "split", span: 5, group: "Cost", tags: ["vendor", "anthropic", "openai", "cursor", "cost"], build: ({ f }) => {
    const v = f.st.dollar.vendor.filter((x) => x.cost > 0); if (!v.length) return null;
    const top = topBy(v, (x) => x.share);
    return { title: "Spend by vendor", rows: v.map((x, i) => ({ name: x.name, n: pct(x.share), w: x.share / top, color: i === 0 ? "var(--accent)" : i === 1 ? "var(--accent-60)" : "var(--accent-30)", note: fmtUsd(x.cost) })) };
  } }),

  // ---- work mix
  card({ id: "mix.intent", title: "Spend by intent", shape: "split", span: 5, group: "Work mix", tags: ["intent", "mix", "work", "what", "bought", "spend"], build: ({ f }) => {
    const i = f.st.dollar.intent.filter((x) => x.key !== "unlabeled"); if (!i.length) return null;
    const top5 = i.slice(0, 5), rest = i.slice(5).reduce((a, x) => a + x.share, 0);
    const rows = [...top5.map((x) => ({ name: x.name, n: pct(x.share), w: x.share, color: x.color, filter: x.key })), ...(rest ? [{ name: "Everything else", n: pct(rest), w: rest, color: "var(--mm-other)" }] : [])];
    const top = topBy(rows, (r) => r.w);
    return { title: "Spend by intent", sub: "Thirteen labels; five carry a colour of their own.", rows: rows.map((r) => ({ ...r, w: r.w / top })) };
  } }),
  card({ id: "mix.topics", title: "Topics gaining and fading", shape: "roster", span: 7, group: "Work mix", tags: ["topics", "trends", "gaining", "fading", "mix"], build: ({ f, basis }) => {
    const t = f.st.topics; const rows = [...t.gaining.slice(0, 3), ...t.fading.slice(0, 2)]; if (!rows.length) return null;
    const top = topBy(rows, (r) => Math.abs(r.delta));
    const plan = basis === "plan" && f.seat;
    return { title: "Topics gaining and fading", sub: `Against the prior ${f.st.period.days} days. A session's cost splits evenly across its topics.`, rows: rows.map((r) => ({ name: r.topic, sub: r.delta > 0 ? "gaining" : "fading", v: plan ? pts(r.delta / f.seat!.cost) : signed(r.delta, (n) => fmtUsd(n)), w: Math.abs(r.delta) / top, tone: r.delta < 0 ? ("faint" as const) : undefined, action: { kind: "sessions", filter: { topic: r.topic } } })) };
  } }),
  card({ id: "mix.when", title: "When the work happens", shape: "grid", span: 7, group: "Work mix", tags: ["when", "time", "hours", "calendar", "rhythm", "weekend", "after-hours"], build: ({ f }) => {
    const g = f.st.burn; if (!g.total) return null;
    const order = [1, 2, 3, 4, 5, 6, 0];
    const rows = order.map((d) => ({ label: DOW[d], cells: g.grid[d].map((v) => (g.max ? Math.sqrt(v / g.max) : 0)) }));
    let peak = { d: 0, h: 0, v: -1 }, after = 0, weekend = 0;
    g.grid.forEach((row, d) => row.forEach((v, h) => { if (v > peak.v) peak = { d, h, v }; if (d === 0 || d === 6) weekend += v; else if (h < 8 || h >= 19) after += v; }));
    const hh = (h: number) => (h === 0 ? "12am" : h < 12 ? `${h}am` : h === 12 ? "12pm" : `${h - 12}pm`);
    return { title: "When the work happens", sub: "Local day of week by hour, by spend. Shape, not precision.", rows, foot2: `Peak ${DOW[peak.d]} ${hh(peak.h)} · after-hours ${pct(after / g.total)} · weekends ${pct(weekend / g.total)}.` };
  } }),
  card({ id: "mix.records", title: "Latest records", shape: "records", span: 5, group: "Work mix", tags: ["records", "sessions", "latest", "list", "ledger"], build: ({ f, basis }) => {
    if (!f.st.sessions.length) return null;
    return { title: "Latest records", sub: "Around 2 KB each, labels only. Open one to see all of it.", rows: recordRows(f.st.sessions, f, basis, 8), foot2: "Labels are classifier output, never prompt text." };
  } }),
  card({ id: "mix.produced", title: "What the work produced", shape: "roster", span: 12, group: "Work mix", tags: ["produced", "outcomes", "output", "commits", "prs", "shipped", "lines"], build: ({ f }) => {
    const o = f.outcomes; if (!o.total) return null;
    return { title: "What the work produced", sub: "Every finished thing a session left behind, and where the agent read it. Eight kinds, counted the same way everywhere.", rows: kindRows(o.byKind),
      foot2: countedNote(f) ?? `${fmtNum(o.nonGit)} of ${fmtNum(o.total)} outcomes never touched a repository. A commit is one column of eight, not the definition of output.` };
  } }),
  card({ id: "mix.work", title: "Work, personal, unattributed", shape: "split", span: 5, group: "Work mix", tags: ["work", "personal", "relatedness", "unattributed", "mix"], build: ({ f }) => {
    const w = f.st.work.slices.filter((x) => x.share > 0); if (!w.length) return null;
    const color: Record<string, string> = { work: "var(--accent)", personal: "var(--warn)", unattributed: "var(--quiet)", unlabeled: "var(--mm-unlabeled)" };
    return { title: "Work, personal, unattributed", sub: "Personal is recorded only on positive evidence, never inferred from silence.", rows: w.map((x) => ({ name: x.name, n: pct(x.share), w: x.share, color: color[x.key] ?? "var(--accent)", note: `${fmtNum(x.sessions)} sessions${x.confidence != null ? ` · ${pct(x.confidence)} mean confidence` : ""}` })) };
  } }),
  card({ id: "mix.autonomy", title: "Tool calls per prompt", shape: "figure", span: 4, group: "Work mix", tags: ["autonomy", "agent", "tools", "calls", "delegation"], build: ({ f }) => {
    const a = f.st.autonomy; if (!a.current) return null;
    const d = change(a.current, a.prev);
    return { title: "Tool calls per prompt", value: a.current.toFixed(1), delta: d.text, good: d.good, foot: "how far the agent runs on each ask" };
  } }),
  card({ id: "mix.delegation", title: "Delegated to subagents", shape: "figure", span: 4, group: "Work mix", tags: ["subagents", "delegation", "agents", "autonomy"], build: ({ f }) => {
    const d = f.st.kpis.delegation; if (!d.share) return null;
    const c = change(d.share, d.prevShare);
    return { title: "Delegated to subagents", value: pct(d.share), delta: c.text, good: null, foot: "share of spend run by a subagent" };
  } }),
  card({ id: "mix.labelled", title: "Labelled share of spend", shape: "trend", span: 6, group: "Work mix", tags: ["labelled", "classification", "coverage", "labels", "trend"], build: ({ f }) => {
    const ss = f.st.sessions; if (!ss.length) return null;
    const all = perBucket(f, ss, (s) => s.cost_usd), lab = perBucket(f, ss, (s) => (s.intent ? s.cost_usd : 0));
    return { title: "Labelled share of spend", sub: "Share of each bucket's spend that carries an intent label.", chart: { kind: "columns" as const, values: all.map((v, i) => (v ? (lab[i] / v) * 100 : 0)), labels: bucketLabels(f), fmt: "pct" as const } };
  } }),

  // ---- delivered thinking
  card({ id: "think.median", title: "Median thinking per invocation", shape: "figure", span: 4, group: "Thinking", tags: ["thinking", "effort", "reasoning", "tokens", "model"], build: ({ f }) => {
    const t = f.st.thinking; if (!t.coverage.measured || t.overall.p50 == null) return null;
    const d = t.drift && t.drift.earlier.p50 && t.drift.later.p50 != null ? change(t.drift.later.p50, t.drift.earlier.p50) : { text: "", good: null };
    return { title: "Median thinking per invocation", value: `${fmtNum(t.overall.p50)}`, delta: d.text ? `${d.text.replace("on the prior period", "second half vs first")}` : "", good: null, foot: `thinking tokens · P90 ${fmtNum(t.overall.p90 ?? 0)} · ${fmtNum(t.overall.invocations)} invocations` };
  } }),
  card({ id: "think.zero", title: "Invocations that did no thinking", shape: "figure", span: 4, group: "Thinking", tags: ["thinking", "zero", "effort", "reasoning"], build: ({ f }) => {
    const t = f.st.thinking; if (!t.coverage.measured || t.overall.zero_share == null) return null;
    return { title: "Invocations with no thinking", value: pct(t.overall.zero_share), delta: t.overall.turn_zero_share != null ? `${pct(t.overall.turn_zero_share)} of whole turns` : "", good: null, foot: "a zero is measured, never assumed from silence" };
  } }),
  card({ id: "think.turn", title: "Median thinking per turn", shape: "figure", span: 4, group: "Thinking", tags: ["thinking", "turn", "effort", "reasoning"], build: ({ f }) => {
    const t = f.st.thinking; if (!t.coverage.measured || t.overall.turn_p50 == null) return null;
    return { title: "Median thinking per turn", value: fmtNum(t.overall.turn_p50), delta: `P90 ${fmtNum(t.overall.turn_p90 ?? 0)}`, good: null, foot: `thinking tokens across a whole turn · ${fmtNum(t.overall.turns)} turns` };
  } }),
  card({ id: "think.regimes", title: "By model and effort", shape: "roster", span: 7, group: "Thinking", tags: ["thinking", "model", "effort", "regime", "reasoning"], build: ({ f }) => {
    const r = f.st.thinking.regimes.slice(0, 8); if (!r.length) return null;
    const top = topBy(r, (x) => x.p50 ?? 0);
    return { title: "What each effort setting delivered", sub: "Median thinking tokens per invocation, per model × effort.", rows: r.map((x) => ({ name: `${shortModel(x.model)} · ${x.effort}`, sub: `${fmtNum(x.invocations)} invocations · ${x.zero_share != null ? pct(x.zero_share) : "—"} zero · turn median ${fmtNum(x.turn_p50 ?? 0)}`, v: fmtNum(x.p50 ?? 0), w: (x.p50 ?? 0) / top })) };
  } }),
  card({ id: "think.drift", title: "Did the median move?", shape: "roster", span: 5, group: "Thinking", tags: ["thinking", "drift", "change", "effort"], build: ({ f }) => {
    const d = f.st.thinking.drift_by.filter((x) => x.change != null); if (!d.length) return null;
    const top = topBy(d, (x) => Math.abs(x.change ?? 0));
    const name: Record<string, string> = { turn: "Every turn equal", day: "Every day equal", session: "Every session equal", project: "Every project equal", invocation: "Single invocations" };
    return { title: "Did the median move?", sub: "Second half of the period against the first, counted five ways. A change that survives all five is real.", rows: d.map((x) => ({ name: name[x.weighting] ?? x.weighting, sub: `${fmtNum(x.earlier ?? 0)} → ${fmtNum(x.later ?? 0)} tokens`, v: `${(x.change ?? 0) >= 0 ? "+" : "−"}${Math.abs(Math.round((x.change ?? 0) * 100))}%`, w: Math.abs(x.change ?? 0) / top, tone: (x.change ?? 0) < 0 ? ("warn" as const) : undefined })) };
  } }),
  card({ id: "think.trend", title: "Median thinking over time", shape: "trend", span: 12, group: "Thinking", tags: ["thinking", "trend", "effort", "over", "time"], build: ({ f }) => {
    const tr = f.st.thinking.trend; if (tr.length < 2) return null;
    const vals = f.buckets.map(() => ({ s: 0, n: 0 }));
    for (const p of tr) { if (p.p50 == null) continue; const i = f.buckets.findIndex((b, j) => new Date(p.day + "T12:00:00") >= b.t && (j === f.buckets.length - 1 || new Date(p.day + "T12:00:00") < f.buckets[j + 1].t)); if (i >= 0) { vals[i].s += p.p50; vals[i].n++; } }
    return { title: "Median thinking over time", sub: "Thinking tokens per invocation, smoothed daily and averaged per bucket.", chart: { kind: "columns" as const, values: vals.map((v) => (v.n ? v.s / v.n : 0)), labels: bucketLabels(f), fmt: "tokens" as const } };
  } }),

  // ---- trust
  card({ id: "trust.stored", title: "What lands in the store", shape: "stored", span: 5, group: "Trust", tags: ["privacy", "stored", "trust", "security", "data"], build: () => ({ title: "What lands in the store", sub: "All of it, on one card.", rows: STORED, foot2: "Prompt content is read where it lives, classified, and discarded — it never reaches a Metermark disk." }) }),
  card({ id: "trust.privacy", title: "Privacy receipt", shape: "receipt", span: 5, group: "Trust", tags: ["privacy", "receipt", "trust", "stored", "bytes"], build: ({ f }) => {
    const p = f.st.privacy;
    return { title: "Privacy receipt", sub: "What the store holds, itemized.", rows: [
      { name: "Session records", v: fmtNum(p.sessionsTotal) }, { name: "Average record", v: fmtBytes(p.avgRecordBytes) }, { name: "Whole store", v: fmtBytes(p.storeBytes) },
      { name: "Corrections", v: fmtNum(p.corrections) }, { name: "Classifier", v: f.ds.classifier.model },
    ], totalLabel: "Prompts stored", total: "0" };
  } }),
  card({ id: "trust.cannot", title: "What nobody can see yet", shape: "stored", span: 7, group: "Trust", tags: ["gaps", "coverage", "trust", "honest", "blind"], build: ({ f }) => (f.ds.cannotSee.length ? { title: "What nobody can see yet", sub: "Stated plainly, so the coverage number is one you can repeat.", rows: f.ds.cannotSee.map((t) => ({ ok: false, text: t })) } : null) }),
  card({ id: "trust.coverage", title: "Coverage by tap", shape: "roster", span: 12, group: "Trust", tags: ["coverage", "taps", "sources", "trust", "tools"], build: ({ f }) => {
    const stat = new Map(f.st.coverage.map((c) => [c.id, c]));
    const taps = f.ds.coverage.filter((c) => c.tier !== "discovery"); if (!taps.length) return null;
    const depth: Record<string, string> = { content: "content", metadata: "metadata", aggregate: "aggregate", none: "nothing" };
    const rows = taps.map((c) => { const s = stat.get(c.id); const n = c.writes === "usage_days" ? s?.rows ?? 0 : s?.sessions ?? 0; return { c, s, n }; });
    const top = topBy(rows, (r) => r.n);
    return { title: "Coverage by tap", sub: "What each tap can see, how deep, and what landed this period.", rows: rows.map(({ c, s, n }) => ({ name: `${c.label}${c.fixture ? " · fixture" : ""}`, sub: `${depth[c.depth]} depth · ${c.tap}${s?.users ? ` · ${s.users} people` : ""}`, v: !c.present ? "absent" : c.writes === "usage_days" ? `${fmtNum(n)} days` : fmtNum(n), w: n / top, tone: c.present ? undefined : ("faint" as const), action: c.writes === "sessions" && n ? { kind: "sessions" as const, filter: { source: c.id } } : undefined })) };
  } }),
  card({ id: "trust.agents", title: "Agent versions", shape: "roster", span: 6, group: "Trust", tags: ["agents", "versions", "update", "trust", "profile"], build: ({ f }) => {
    const a = f.st.agents; if (!a.length) return null;
    const cur = f.st.profileCurrent, top = topBy(a, (x) => x.sessions);
    return { title: "Agent versions", sub: "An agent behind the newest analysis has not re-read its history yet; it updates itself within a day of running.", rows: a.map((x) => ({ name: x.agentVersion ?? "before 0.2", sub: `${x.profile == null ? "unversioned" : `profile v${x.profile}${cur != null && x.profile < cur ? " · behind" : ""}`} · ${x.people} ${x.people === 1 ? "person" : "people"} · last ${fmtDate(x.lastAt)}`, v: fmtNum(x.sessions), w: x.sessions / top, tone: x.profile == null || (cur != null && x.profile < cur) ? ("warn" as const) : undefined })) };
  } }),
  card({ id: "trust.reconcile", title: "Vendor dollars against local", shape: "figure", span: 6, group: "Trust", tags: ["reconciliation", "vendor", "drift", "trust", "admin", "cost"], build: ({ f }) => {
    const r = f.st.reconciliation; if (!r.pairs) return null;
    return { title: "Vendor dollars against local", value: `${r.drift >= 0 ? "+" : "−"}${Math.abs(r.drift * 100).toFixed(1)}%`, delta: `${fmtNum(r.pairs)} person-days compared`, good: Math.abs(r.drift) < 0.1, foot: `${fmtUsd(r.adminTotal)} vendor-reported against ${fmtUsd(r.localTotal)} priced locally — compared, never summed`, foot2: r.fixture ? "The org tap here is a fixture." : undefined };
  } }),
  card({ id: "trust.org", title: "The org tier", shape: "roster", span: 12, group: "Trust", tags: ["org", "admin", "vendor", "roster", "team", "usage"], build: ({ f }) => {
    const r = f.st.roster.slice(0, 10); if (!r.length) return null;
    const top = topBy(r, (x) => x.vendorUsd || x.requests);
    return { title: "What the vendor admin APIs see", sub: "Per-person activity from the org taps. It overlaps the local sessions, so it is compared, never summed.", rows: r.map((x) => ({ name: x.person.name, ini: initials(x.person.name), sub: `${x.sources.join(", ")} · ${x.daysActive} days · ${fmtNum(x.requests)} requests${x.acceptRate != null ? ` · ${pct(x.acceptRate)} accepted` : ""}`, v: x.vendorUsd ? fmtUsd(x.vendorUsd) : fmtNum(x.requests), w: (x.vendorUsd || x.requests) / top, action: { kind: "person", email: x.person.email } })) };
  } }),
  card({ id: "trust.week", title: "This week in AI", shape: "note", span: 12, group: "Trust", tags: ["week", "summary", "email", "exec", "digest", "movers"], build: ({ f }) => ({ title: "This week in AI", sub: "Five facts, filled from the numbers. The sentences are templates; the numbers are real.", body: f.st.week.map((w) => `${w.kind}. ${w.text}`) }) }),

  // ---- one person
  card({ id: "me.habits", title: "Five habits, and where you stand", shape: "habits", span: 7, group: "You", tags: ["habits", "coaching", "practice", "me", "skills", "improve"], build: ({ me, other }) => {
    if (!me?.habits || other) return null;
    return { title: "Five habits, and where you stand", sub: `Scored from how you worked, not what you worked on. The tick is your ${me.cohort}'s median.`, rows: me.habits, cohort: me.cohort, foot2: `Scored on ${me.habitSessions} ${me.habitSessions === 1 ? "session" : "sessions"}. One habit is a flaw, where lower is better.` };
  } }),
  card({ id: "me.change", title: "The one change worth making", shape: "note", span: 5, group: "You", tags: ["coaching", "habits", "advice", "improve", "me", "tip"], build: ({ me, other }) => {
    if (!me?.habits || other) return null;
    const gap = (h: { me: number; med: number; flaw: boolean }) => (h.flaw ? h.me - h.med : h.med - h.me);
    const worst = [...me.habits].sort((a, b) => gap(b) - gap(a))[0];
    if (!worst || gap(worst) <= 0.02) return { title: "Nothing stands out", fill: "accent", body: ["All five habits sit at or above your " + me.cohort + "'s median this period. Keep scoping the ask and checking the result."], foot2: "Drawn from your own sessions, not a generic tip." };
    const hi = me.sessions.filter((s) => s.practice && (worst.flaw ? s.practice[worst.key] < 0.5 : s.practice[worst.key] >= 0.5));
    const lo = me.sessions.filter((s) => s.practice && !(worst.flaw ? s.practice[worst.key] < 0.5 : s.practice[worst.key] >= 0.5));
    const mpp = (ss: SessionRecord[]) => { const p = ss.reduce((a, s) => a + s.human_turns, 0); return p ? ss.reduce((a, s) => a + s.active_ms, 0) / 6e4 / p : 0; };
    const cmp = hi.length >= 3 && lo.length >= 3 && mpp(hi) > mpp(lo) ? ` Sessions where you did it carried ${mpp(hi).toFixed(1)} minutes of agent work per prompt, against ${mpp(lo).toFixed(1)} where you did not.` : "";
    return { title: "The one change worth making", fill: "accent", body: [`${worst.name}${worst.flaw ? " is where you sit furthest above" : " is where you sit furthest below"} your ${me.cohort}: ${pct(worst.me)} against a median of ${pct(worst.med)}.${cmp}`], foot2: "Drawn from your own sessions, not a generic tip." };
  } }),
  card({ id: "me.produced", title: "What you finished", shape: "roster", span: 12, group: "You", tags: ["produced", "outcomes", "me", "commits", "prs", "finished"], build: ({ me, other }) => {
    if (!me || !me.out) return null;
    const nonGit = me.out - me.commits - me.prs;
    return { title: other ? "What they finished" : "What you finished", sub: "The same eight kinds the org is counted in.", rows: kindRows(me.byKind), foot2: nonGit ? `${fmtNum(nonGit)} of ${fmtNum(me.out)} never touched a repository.` : undefined };
  } }),
  card({ id: "me.receipt", title: "Your period, itemized", shape: "receipt", span: 4, group: "You", tags: ["me", "time", "receipt", "hours", "intent"], build: ({ f, me, other }) => {
    if (!me || !me.activeMs) return null;
    return { title: `${other ? "Their" : "Your"} ${periodWord(f.st.period.days)}`, sub: "Agent time, itemized by intent.", rows: me.byIntent.slice(0, 6).map((x) => ({ name: x.name, v: fmtHrs(x.ms), color: x.color })), totalLabel: "Agent time", total: fmtHrs(me.activeMs), foot2: `${fmtUsd(me.spend)} at list price, not billed to anyone per token.` };
  } }),
  card({ id: "me.mix", title: "Where the time went", shape: "split", span: 4, group: "You", tags: ["me", "mix", "time", "intent", "change"], build: ({ me, other }) => {
    if (!me || !me.byIntent.length) return null;
    const rows = me.byIntent.slice(0, 5), top = topBy(rows, (r) => r.share);
    return { title: "Where the time went", sub: `${other ? "Their" : "Your"} mix against the prior period.`, rows: rows.map((r) => ({ name: r.name, n: pct(r.share), w: r.share / top, color: r.color, note: me.prev.length ? `${pts(r.share - r.prevShare)}` : undefined })), foot2: me.newTopics.length ? `New topics: ${me.newTopics.join(", ")}.` : undefined };
  } }),
  card({ id: "me.stored", title: "What is stored about you", shape: "stored", span: 4, group: "You", tags: ["privacy", "me", "stored", "trust"], build: ({ me, other }) => (me ? { title: other ? "What is stored about them" : "What is stored about you", sub: "All of it, on one card.", rows: STORED.slice(0, 4).concat(STORED.slice(5)), foot2: `${fmtBytes(me.avgBytes)} × ${me.sessions.length} sessions this period.` } : null) }),
  card({ id: "me.seat", title: "Your seat", shape: "figure", span: 6, group: "You", tags: ["seat", "plan", "me", "value", "subscription"], build: ({ f, me, other }) => {
    if (!me?.seatPrice) return null;
    const cost = me.seatPrice * (f.st.period.days / 30);
    return { title: other ? "Their seat" : "Your seat", value: pct(me.seatEquiv / cost), delta: `of a ${usd0(me.seatPrice)}/mo ${me.seatPlan}`, good: me.seatEquiv >= cost, foot: `${fmtUsd(me.seatEquiv)} of work a metered account would have billed, against ${usd0(cost)} of seat for the window.`, foot2: "Value against price — not a rate-limit reading." };
  } }),
  card({ id: "me.mpp", title: "Minutes of agent work per prompt", shape: "trend", span: 8, group: "You", tags: ["me", "leverage", "prompt", "minutes", "trend", "coaching"], build: ({ f, me }) => {
    if (!me || me.mppSeries.filter((v) => v > 0).length < 2) return null;
    return { title: "Minutes of agent work per prompt", sub: "Rising means each prompt carries more.", chart: { kind: "columns" as const, values: me.mppSeries, labels: bucketLabels(f), fmt: "min" as const }, foot2: `${me.mpp.toFixed(1)} this period · org ${f.st.kpis.human.minutesPerPrompt.toFixed(1)}` };
  } }),
  card({ id: "me.records", title: "Your latest sessions", shape: "records", span: 12, group: "You", tags: ["me", "records", "sessions", "latest"], build: ({ f, me, basis, other }) => (me?.sessions.length ? { title: other ? "Their latest sessions" : "Your latest sessions", rows: recordRows(me.sessions, f, basis, 8) } : null) }),
];

/**
 * Each published org dimension, as library cards: spend by value (a split) and the values ranked by
 * sessions with how each was assigned (a roster). Built from the dataset's schema, so a dimension an org
 * publishes appears in every screen and the builder without a release.
 */
export function dimensionDefs(dims: Dimension[] | undefined): CardDef[] {
  return (dims ?? []).flatMap((d) => {
    const tags = ["labels", "dimension", "yours", d.key, ...d.name.toLowerCase().split(/\s+/), ...d.values.flatMap((v) => v.name.toLowerCase().split(/\s+/))];
    const tally = (f: Facts) => {
      const m = new Map<string, { cost: number; n: number; people: Set<string>; rule: number; described: number; correction: number }>();
      for (const s of f.st.sessions) {
        const l = s.labels?.[d.key]; const k = l?.v ?? "";
        const t = m.get(k) ?? { cost: 0, n: 0, people: new Set<string>(), rule: 0, described: 0, correction: 0 };
        t.cost += s.cost_usd; t.n += 1; if (s.user_email) t.people.add(s.user_email.toLowerCase());
        if (l?.m === "rule" || l?.m === "described" || l?.m === "correction") t[l.m] += 1;
        m.set(k, t);
      }
      return m;
    };
    const nameOf = (k: string) => (k ? d.values.find((v) => v.key === k)?.name ?? k : "Unassigned");
    return [
      card({ id: `dim.${d.key}`, title: `Spend by ${d.name.toLowerCase()}`, shape: "split", span: 6, group: "Your labels", tags, build: ({ f }) => {
        const m = tally(f); const total = [...m.values()].reduce((a, t) => a + t.cost, 0); if (!total) return null;
        const rows = [...m.entries()].filter(([k]) => k).sort((a, b) => b[1].cost - a[1].cost);
        const un = m.get("");
        const top = Math.max(1e-9, ...rows.map(([, t]) => t.cost), un?.cost ?? 0);
        const colors = ["var(--accent)", "var(--mm-s3)", "var(--mm-s4)", "var(--mm-s5)", "var(--mm-s2)", "var(--accent-40)"];
        return { title: `Spend by ${d.name.toLowerCase()}`, sub: d.description || `Your ${d.name.toLowerCase()} dimension, from rules and descriptions.`,
          rows: [...rows.map(([k, t], i) => ({ name: nameOf(k), n: pct(t.cost / total), w: t.cost / top, color: colors[i % colors.length], note: `${fmtNum(t.n)} sessions · ${t.people.size} people` })), ...(un ? [{ name: "Unassigned", n: pct(un.cost / total), w: un.cost / top, color: "var(--mm-unlabeled)", note: `${fmtNum(un.n)} sessions nothing placed` }] : [])] };
      } }),
      card({ id: `dim.${d.key}.values`, title: `${d.name}, value by value`, shape: "roster", span: 6, group: "Your labels", tags, build: ({ f }) => {
        const m = tally(f); const rows = [...m.entries()].filter(([k]) => k).sort((a, b) => b[1].n - a[1].n); if (!rows.length) return null;
        const top = Math.max(1, ...rows.map(([, t]) => t.n));
        return { title: `${d.name}, value by value`, sub: "Sessions per value, and how each was placed.",
          rows: rows.map(([k, t]) => ({ name: nameOf(k), sub: [t.rule && `${fmtNum(t.rule)} by rule`, t.described && `${fmtNum(t.described)} described`, t.correction && `${fmtNum(t.correction)} corrected`].filter(Boolean).join(" · ") || "—", v: fmtNum(t.n), w: t.n / top, action: { kind: "sessions" as const, filter: { label: `${d.key}=${k}` } } })),
          foot2: m.get("")?.n ? `${fmtNum(m.get("")!.n)} sessions unassigned — no rule matched and no description fit with enough confidence.` : undefined };
      } }),
    ];
  });
}
/** The library plus this org's dimension cards. */
export const libraryFor = (c: Pick<Ctx, "f">): CardDef[] => [...LIBRARY, ...dimensionDefs(c.f.ds.taxonomy?.dimensions)];

export const CARD = new Map(LIBRARY.map((c) => [c.id, c]));
export interface CardRef { id: string; span?: Span }
export interface Placed { ref: CardRef; def: CardDef; card: Card; span: Span }

const ref0 = (refs: CardRef[]) => refs.some((r) => r.id.startsWith("dim."));
/** Resolve a board's refs against the library; cards the data cannot answer drop out. */
export function place(refs: CardRef[], ctx: Ctx): Placed[] {
  const out: Placed[] = [];
  const dyn = ref0(refs) ? new Map(dimensionDefs(ctx.f.ds.taxonomy?.dimensions).map((d) => [d.id, d])) : null;
  for (const ref of refs) {
    const def = CARD.get(ref.id) ?? dyn?.get(ref.id); if (!def) continue;
    let card: Card | null = null;
    try { card = def.build(ctx); } catch (err) { console.warn(`card ${ref.id} failed`, err); }
    if (card) out.push({ ref, def, card, span: ref.span ?? def.span });
  }
  return out;
}

/** Pick cards for a plain-words request by tag overlap. Honest by construction: only library cards, only those with data. */
export function cardsForPrompt(prompt: string, ctx: Ctx): CardRef[] {
  const words = prompt.toLowerCase().split(/[^a-z0-9-]+/).filter((w) => w.length > 2);
  const stem = (w: string) => w.replace(/(ing|ers|ed|es|s)$/, "");
  const ws = new Set(words.map(stem));
  const scored = libraryFor(ctx).map((d) => ({ d, score: d.tags.reduce((a, t) => a + (ws.has(stem(t)) ? 2 : 0), 0) + d.title.toLowerCase().split(/\s+/).reduce((a, t) => a + (ws.has(stem(t)) ? 1 : 0), 0) }))
    .filter((x) => x.score > 0).sort((a, b) => b.score - a.score);
  const picked: CardRef[] = [];
  for (const { d } of scored) { if (picked.length >= 7) break; if (place([{ id: d.id }], ctx).length) picked.push({ id: d.id }); }
  if (!picked.some((p) => p.id === "org.sentence")) picked.unshift({ id: "org.sentence" });
  return picked;
}
