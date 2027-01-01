"use client";
/**
 * The Ledger dashboard: a rail of questions on the left, one answer at a time on the right. Every screen
 * reads the same Facts for the chosen period and cost basis, so the rail, the verdict and the cards
 * cannot disagree. Renders for the public demo (/demo) and a signed-in org (/dashboard) alike.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AccountMenu } from "@/components/AccountMenu";
import { Wordmark } from "@/components/Logo";
import { DashCtx, type Filters } from "@/components/dashboard/ctx";
import { TooltipProvider } from "@/components/dashboard/Tooltip";
import { useTheme } from "@/components/dashboard/shell";
import { isEmptyDataset } from "@/lib/dashboard/access";
import { generateDemo } from "@/lib/dashboard/demo-data";
import { computeStats, makePeriod, type PeriodKey } from "@/lib/dashboard/stats";
import { harnessName } from "@/lib/dashboard/taxonomy";
import type { Dataset, SessionRecord } from "@/lib/dashboard/types";
import { applyRules, mergeLabels, type Dimension, type LabelValue } from "@metermark/core/dimensions";
import { fmtNum } from "@/lib/dashboard/format";
import { computeFacts, computeMe, pickMe, type Basis } from "@/lib/ledger/facts";
import type { Action } from "@/lib/ledger/cards";
import { ANSWERS, screenFor } from "@/lib/ledger/screens";
import { loadViews, local, remoteViews, storeViews, type Board, type SavedView, type ViewScope } from "@/lib/ledger/boards";
import { LedgerCtx, routeHash, useHashRoute, type LedgerApi, type Route } from "./ctx";
import { AnswerView, OverviewView } from "./Views";
import { SessionView, SessionsView } from "./Sessions";
import { BuilderView, PeopleView, SetupView, VocabularyView } from "./Workspace";
import { SchemaView } from "./Schema";

export interface LedgerAccount { email: string; name?: string | null; orgName?: string | null }
type CorrectionField = "intent" | "work_relatedness" | `label:${string}`;

/** One field of one session as a correction would leave it: a built-in label, or an org dimension stamped `correction`. */
function withField(x: SessionRecord, field: CorrectionField, value: string | null, revertTo?: LabelValue): SessionRecord {
  if (!field.startsWith("label:")) return { ...x, [field]: value };
  const key = field.slice(6);
  const labels = { ...x.labels };
  if (revertTo) labels[key] = revertTo; else if (value === null) delete labels[key]; else labels[key] = { v: value === "unassigned" ? null : value, m: "correction", c: 1 };
  return { ...x, labels };
}
const fieldValue = (x: SessionRecord, field: CorrectionField): string | null => (field.startsWith("label:") ? x.labels?.[field.slice(6)]?.v ?? null : (x[field as "intent" | "work_relatedness"] ?? null));

function applyCorrection(d: Dataset, id: string, field: CorrectionField, value: string | null, note: string | null, revert = false, revertTo?: LabelValue): Dataset {
  const sessions = d.sessions.map((x) => (x.session_id === id ? withField(x, field, value, revert ? revertTo : undefined) : x));
  if (revert) {
    const i = d.corrections.findIndex((c) => c.session_id === id && c.field === field && c.id < 0);
    return { ...d, sessions, corrections: i < 0 ? d.corrections : d.corrections.filter((_, j) => j !== i) };
  }
  const prev = d.sessions.find((x) => x.session_id === id);
  const old = prev ? fieldValue(prev, field) : null;
  // optimistic rows get negative ids so a failed save can find and remove exactly this one
  return { ...d, sessions, corrections: [{ id: -Date.now(), session_id: id, field, old_value: old, new_value: value ?? "", note, created_at: new Date().toISOString() }, ...d.corrections] };
}

/**
 * `embed` renders the same app inside another page (the marketing homepage): routing is local state, the
 * shell is a fixed-height window that scrolls inside itself, and the rail's foot links into /demo at the
 * screen being shown instead of offering account and theme controls (the host page owns those).
 */
export interface LedgerEmbed { initial?: Route; height?: number }

export function LedgerApp({ dataset, account, embed }: { dataset: Dataset; account?: LedgerAccount; embed?: LedgerEmbed }) {
  const mainRef = useRef<HTMLDivElement>(null);
  const [real, setReal] = useState<Dataset | null>(null);
  const [sampleDs, setSampleDs] = useState<Dataset | null>(null);
  const [route, go] = useHashRoute(embed ? { initial: embed.initial ?? { v: "overview" }, scrollTo: () => mainRef.current?.scrollTo({ top: 0 }) } : undefined);
  const [period, setPeriod] = useState<PeriodKey>("30d");
  const [basisPick, setBasis] = useState<Basis | null>(null);
  const [filters, setFilters] = useState<Filters>({});
  const [views, setViews] = useState<SavedView[]>([]);
  const [theme, cycleTheme] = useTheme();
  const realRef = useRef<Dataset | null>(null);
  realRef.current = real;

  const empty = !dataset.demo && isEmptyDataset(dataset);
  // A signed-in org keeps its views on the server, where they can be shared; the demo keeps them in this browser.
  const sharedViews = !dataset.demo && !!account;
  useEffect(() => { setReal(dataset); }, [dataset]);
  useEffect(() => {
    if (!sharedViews) { setViews(loadViews()); return; }
    let live = true;
    remoteViews.list().then((v) => { if (live) setViews(v); }).catch((err: unknown) => console.warn("saved views did not load", err));
    return () => { live = false; };
  }, [sharedViews]);
  // An org with nothing ingested lands on Get started; every other screen previews the demo org behind a banner.
  useEffect(() => { if (empty && !sampleDs) setSampleDs(generateDemo(new Date())); }, [empty, sampleDs]);
  useEffect(() => { if (empty && !window.location.hash) go({ v: "start" }); }, [empty]); // eslint-disable-line react-hooks/exhaustive-deps

  const sample = empty && route.v !== "start";
  const ds = sample ? sampleDs : real;
  const st = useMemo(() => (ds ? computeStats(ds, makePeriod(period, new Date(ds.generated_at))) : null), [ds, period]);
  const f = useMemo(() => (ds && st ? computeFacts(ds, st) : null), [ds, st]);
  const basis: Basis = f?.seat ? basisPick ?? f.defaultBasis : "api";
  const meEmail = useMemo(() => (f ? pickMe(f, sample ? null : account?.email) : null), [f, account?.email, sample]);
  const me = useMemo(() => (f && meEmail ? computeMe(f, meEmail) : null), [f, meEmail]);

  const act = useCallback((a: Action) => {
    if (a.kind === "session") go({ v: "session", id: a.id });
    else if (a.kind === "person") go({ v: "person", email: a.email.toLowerCase() });
    else { setFilters(a.filter as Filters); go({ v: "sessions" }); }
  }, [go]);

  // Corrections apply optimistically; on a live org they are posted and rolled back if the server refuses.
  const correct = useCallback((id: string, field: CorrectionField, value: string, note: string | null) => {
    if (sample) { setSampleDs((d) => (d ? applyCorrection(d, id, field, value, note) : d)); return; }
    const before = realRef.current?.sessions.find((x) => x.session_id === id);
    if (!before) return;
    const old = fieldValue(before, field);
    const oldLabel = field.startsWith("label:") ? before.labels?.[field.slice(6)] : undefined;
    setReal((d) => (d ? applyCorrection(d, id, field, value, note) : d));
    if (dataset.demo) return;
    fetch("/api/v1/corrections", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ session_id: id, field, value, note }) })
      .then((res) => { if (!res.ok) throw new Error(`HTTP ${res.status}`); })
      .catch((err: unknown) => { console.warn("correction was not saved; reverting", err); setReal((d) => (d ? applyCorrection(d, id, field, old, null, true, oldLabel) : d)); });
  }, [dataset.demo, sample]);

  /** The demo has no server: publishing a schema re-labels the in-memory org by rule, the way a publish does on a live one. */
  const publishLocal = useCallback((dims: Dimension[]) => {
    const apply = (d: Dataset | null): Dataset | null => d && ({
      ...d, taxonomy: { version: (d.taxonomy?.version ?? 1) + 1, dimensions: dims, published_at: new Date().toISOString(), backfill_from: d.taxonomy?.backfill_from ?? null },
      sessions: d.sessions.map((s) => ({ ...s, labels: mergeLabels(dims, { rules: applyRules(dims, s), described: s.labels, previous: s.labels }) })),
    });
    if (sample) setSampleDs(apply); else setReal(apply);
  }, [sample]);
  const saveView = useCallback(async (b: Board, scope: ViewScope, id?: string): Promise<SavedView> => {
    const v = sharedViews ? await (id ? remoteViews.update(id, b, scope) : remoteViews.create(b, scope)) : local(b, id ?? `v${Date.now().toString(36)}`);
    setViews((vs) => { const next = id ? vs.map((x) => (x.id === id ? v : x)) : [v, ...vs]; if (!sharedViews) storeViews(next); return next; });
    return v;
  }, [sharedViews]);
  const deleteView = useCallback(async (id: string): Promise<void> => {
    if (sharedViews) await remoteViews.remove(id);
    setViews((vs) => { const next = vs.filter((v) => v.id !== id); if (!sharedViews) storeViews(next); return next; });
  }, [sharedViews]);

  const admin = ds?.viewer?.scope !== "self";
  const dark = theme === "dark" || (theme === "system" && typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches);

  if (!ds || !st || !f) {
    return <div className={`lg${embed ? " embed" : ""}`} style={embed ? { ["--embed-h" as string]: `${embed.height ?? 720}px` } : undefined}><div className="lg-shell"><aside className="lg-rail" /><main className="lg-main lg-skeleton" aria-busy="true" aria-label="Loading the ledger"><div style={{ height: 120 }} /><div style={{ height: 320 }} /><div style={{ height: 240 }} /></main></div></div>;
  }

  const ctx = { f, basis, me, other: false };
  const api: LedgerApi = { ds, f, basis, setBasis, period, setPeriod, route, go, act, me, ctx, filters, setFilters, views, saveView, deleteView, sharedViews, correct, publishLocal, sample, demo: ds.demo, admin };
  const legacy = { ds, st, filters, filter: (x: Filters) => { setFilters(x); go({ v: "sessions" }); }, setFilters, openSession: (id: string) => go({ v: "session", id }), correct };

  const answers = ANSWERS.filter((a) => a.key !== "you" || me);
  const on = (r: Route) => (r.v === route.v && (r.v !== "answer" || (route.v === "answer" && route.key === r.key))) || (r.v === "sessions" && route.v === "session");
  const tools: [Route, string, string][] = [
    ...(admin ? [[{ v: "people" }, "People", "◉"] as [Route, string, string]] : []),
    [{ v: "build", key: null }, "Build a view", "+"], [{ v: "labels" }, "Classification", "◇"], [{ v: "cards" }, "Card vocabulary", "#"], [{ v: "start" }, "Get started", "↓"],
  ];

  let body;
  switch (route.v) {
    case "overview": body = <OverviewView />; break;
    case "sessions": body = <SessionsView />; break;
    case "session": body = <SessionView id={route.id} />; break;
    case "answer": body = <AnswerView answer={route.key === "you" && !me ? "adoption" : route.key} />; break;
    case "person": body = <AnswerView answer="you" person={route.email} />; break;
    case "people": body = admin ? <PeopleView /> : <OverviewView />; break;
    case "build": body = <BuilderView keyName={route.key} />; break;
    case "cards": body = <VocabularyView />; break;
    case "start": body = <SetupView orgName={real?.org.name ?? ds.org.name} live={empty} />; break;
    case "labels": body = <SchemaView />; break;
  }

  return (
    <LedgerCtx.Provider value={api}>
      <DashCtx.Provider value={legacy}>
        <TooltipProvider>
          <div className={`lg${embed ? " embed" : ""}`} style={embed ? { ["--embed-h" as string]: `${embed.height ?? 720}px` } : undefined}>
            <div className="lg-shell">
              <aside className="lg-rail" aria-label="Dashboard navigation">
                <a href="/" className="lg-brand" aria-label="Metermark home">
                  <Wordmark size={24} />
                </a>
                <div className="lg-railgroup">
                  {([[{ v: "overview" }, "Overview", `${fmtNum(st.receipt.sessions)} sessions`], [{ v: "sessions" }, "Sessions", `${fmtNum(ds.sessions.length)} indexed`]] as [Route, string, string][]).map(([r, label, value]) => (
                    <button key={label} type="button" className={`lg-railitem home${on(r) ? " on" : ""}`} onClick={() => go(r)} aria-current={on(r) ? "page" : undefined}><b>{label}</b><span>{value}</span></button>
                  ))}
                </div>
                <div className="lg-railgroup">
                  <div className="lg-raillabel">The answers</div>
                  {answers.map((a) => {
                    const s = screenFor(a.key, f, basis, me);
                    const r: Route = { v: "answer", key: a.key };
                    return (
                      <button key={a.key} type="button" className={`lg-railitem ans${on(r) ? " on" : ""}`} onClick={() => go(r)} aria-current={on(r) ? "page" : undefined}>
                        <i className={`dot ${s.tone}`} aria-hidden="true" />
                        <span><b>{a.label}</b><span>{s.railFacts.map((i) => (s.facts[i] ? `${s.facts[i].v} ${s.facts[i].k.toLowerCase()}` : "")).filter(Boolean).join(" · ")}</span></span>
                      </button>
                    );
                  })}
                </div>
                {views.length ? (
                  <div className="lg-railgroup">
                    <div className="lg-raillabel">Saved views</div>
                    {views.map((v) => (
                      <div key={v.id} className={`lg-railitem saved${route.v === "build" && route.key === v.id ? " on" : ""}`}>
                        <button type="button" onClick={() => go({ v: "build", key: v.id })} title={v.mine ? v.title : `${v.title} — shared by ${v.owner?.name ?? v.owner?.email ?? "someone"}`}>{v.title}</button>
                        {sharedViews ? <span className="scope">{v.scope === "me" ? "only me" : v.scope === "team" ? v.team ?? "team" : "org"}</span> : null}
                        {v.canDelete ? <button type="button" className="x" aria-label={`Delete ${v.title}`} title="Delete this view" onClick={() => { deleteView(v.id).then(() => { if (route.v === "build" && route.key === v.id) go({ v: "build", key: null }); }).catch((err: unknown) => console.warn("the view was not deleted", err)); }}>×</button> : null}
                      </div>
                    ))}
                  </div>
                ) : null}
                <div className="lg-railgroup">
                  <div className="lg-raillabel">Workspace</div>
                  {tools.map(([r, label, glyph]) => <button key={label} type="button" className={`lg-tool${on(r) ? " on" : ""}`} onClick={() => go(r)}><span className="g">{glyph}</span>{label}</button>)}
                </div>
                {embed ? null : <button type="button" className="lg-narrowtheme" onClick={cycleTheme} aria-label={dark ? "Switch to light" : "Switch to dark"} title={dark ? "Switch to light" : "Switch to dark"}>{dark ? "☀" : "☾"}</button>}
                <div className="lg-railfoot">
                  <div className="lg-org">
                    <span className="ini" aria-hidden="true">{(ds.org.name[0] ?? "M").toUpperCase()}</span>
                    <span className="t"><b>{ds.org.name}</b><small>{ds.org.people} {ds.org.people === 1 ? "person" : "people"} · {ds.org.tools.map(harnessName).join(", ") || "no tools yet"}</small></span>
                    {account && !sample ? <AccountMenu email={account.email} name={account.name} orgName={account.orgName} /> : null}
                  </div>
                  {embed ? <a className="lg-btn primary block" href={`/demo${routeHash(route)}`}>Open the full demo →</a>
                    : ds.demo ? <a className="lg-btn primary block" href="/dashboard">Open your dashboard</a> : null}
                  {embed ? null : <div className="lg-footrow">
                    <span className="lg-badge"><i />0 prompts stored</span>
                    <button type="button" className="lg-iconbtn" onClick={cycleTheme} aria-label={dark ? "Switch to light" : "Switch to dark"} title={dark ? "Switch to light" : "Switch to dark"}>{dark ? "☀" : "☾"}</button>
                  </div>}
                </div>
              </aside>
              <div className="lg-col" ref={mainRef}>
                <main className="lg-main">
                  {sample ? (
                    <div className="lg-banner">
                      <span>Sample data. {ds.org.name} is a demo org — install Metermark to see your own.</span>
                      <button type="button" onClick={() => go({ v: "start" })}>Get started</button>
                    </div>
                  ) : null}
                  {body}
                  {embed ? null : <footer className="lg-footer">
                    <span>No transcripts stored, ever. Prompt content is classified in memory and discarded; only labels are written.</span>
                    <span className="mono">{fmtNum(ds.sessions.length)} records · last import {ds.last_import ? new Date(ds.last_import).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "never"}{ds.demo ? " · synthetic data" : ""}</span>
                  </footer>}
                </main>
              </div>
            </div>
          </div>
        </TooltipProvider>
      </DashCtx.Provider>
    </LedgerCtx.Provider>
  );
}
