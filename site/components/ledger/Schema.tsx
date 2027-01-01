"use client";
/**
 * Classification: the built-in labels every session carries, and the org's own dimensions — drafted from
 * plain words, edited value by value, published with a backfill. Live orgs go through /api/v1/taxonomy/*
 * (lib/taxonomy/service.ts); the demo keeps its draft in memory and publishes to its own sample org.
 */
import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { applyRules, draftFromWords, RULE_FIELDS, RULE_OPS, slug, validateDimensions, DimensionError, type Dimension, type DimensionRule, type DimensionValue, type RuleField, type RuleOp } from "@metermark/core/dimensions";
import { fmtDate, fmtNum } from "@/lib/dashboard/format";
import { INTENTS, WORK_KINDS, intentColor } from "@/lib/dashboard/taxonomy";
import { pct } from "@/lib/ledger/cards";
import { useLedger } from "./ctx";
import { Head, Seg } from "./Views";

interface ServerView {
  version: number; published_at: string | null; backfill_from: string | null; dimensions: Dimension[];
  draft: Dimension[] | null; draft_updated_at: string | null; can_edit: boolean;
  coverage: { sessions: number; at_version: number; classified: number; by_dimension: Record<string, { assigned: number; rule: number; described: number; correction: number }> };
}
interface Suggestion { dimension: Dimension; source: "model" | "fallback"; preview: { sessions: number; by_value: Record<string, number>; described_values: number } }

async function api<T>(path: string, method: string, body?: unknown): Promise<T> {
  const r = await fetch(path, { method, credentials: "same-origin", headers: { accept: "application/json", ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const j = (await r.json().catch(() => null)) as (T & { message?: string }) | null;
  if (!r.ok) throw new Error(j?.message ?? `HTTP ${r.status}`);
  return j as T;
}

const EXAMPLES: [string, string][] = [
  ["Customers", "Tag each session with the customer it was for — Acme, Globex or Initech — from the repo or branch, and keep internal work separate."],
  ["Initiatives", "Which company initiative the session moved forward: the self-serve launch, the Postgres migration, or the mobile rewrite."],
  ["Cost centres", "Label sessions by cost centre: R&D, customer support, or sales engineering."],
  ["Product areas", "Group work by product area: billing, onboarding, analytics, or the public API."],
];
const METHOD_TONE: Record<string, string> = { Rule: "rule", Described: "desc", Correction: "corr", Fallback: "fall" };
const ruleText = (r: DimensionRule) => `${r.field} ${r.op} ${r.value}`;

export function SchemaView() {
  const L = useLedger();
  const { ds, f, demo, sample, publishLocal, go } = L;
  const live = L.sharedViews && !sample;
  const router = useRouter();
  const [server, setServer] = useState<ServerView | null>(null);
  const [draft, setDraft] = useState<Dimension[] | null>(null);
  const [pick, setPick] = useState("intent");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [desc, setDesc] = useState("");
  const [proposal, setProposal] = useState<Suggestion | null>(null);
  const [backfill, setBackfill] = useState<"0" | "30" | "90">("30");

  // live: the server's view; demo: the sample org's published schema, editable in memory
  useEffect(() => {
    if (!live) return;
    let on = true;
    api<ServerView>("/api/v1/taxonomy/schema", "GET").then((v) => { if (on) { setServer(v); setDraft(v.draft); } }).catch((e: unknown) => setErr(e instanceof Error ? e.message : "The schema did not load."));
    return () => { on = false; };
  }, [live]);
  const published = live ? server?.dimensions ?? [] : ds.taxonomy?.dimensions ?? [];
  const version = live ? server?.version ?? 1 : ds.taxonomy?.version ?? 1;
  const canEdit = live ? !!server?.can_edit : L.admin;
  const working = draft ?? published;
  const dirty = draft !== null;

  const persist = async (next: Dimension[] | null) => {
    setErr(""); setMsg("");
    if (next) { try { validateDimensions(next); } catch (e) { setDraft(next); if (e instanceof DimensionError) setErr(`${e.message} — saved once every dimension has a valid value.`); return; } }
    setDraft(next);
    if (!live) return;
    setBusy(true);
    try { setServer(next ? await api<ServerView>("/api/v1/taxonomy/schema", "PUT", { dimensions: next }) : await api<ServerView>("/api/v1/taxonomy/schema", "DELETE")); }
    catch (e) { setErr(e instanceof Error ? e.message : "The draft was not saved."); } finally { setBusy(false); }
  };

  const suggest = async () => {
    const text = desc.trim();
    if (text.length < 8) { setErr("Describe the labels first — a sentence is enough."); return; }
    setBusy(true); setErr(""); setProposal(null);
    try {
      if (live) setProposal(await api<Suggestion>("/api/v1/taxonomy/suggest", "POST", { description: text }));
      else {
        const d = validateDimensions([draftFromWords(text)])[0];
        const by: Record<string, number> = {};
        for (const s of ds.sessions.slice(0, 500)) { const l = applyRules([d], s)[d.key]; if (l?.v) by[l.v] = (by[l.v] ?? 0) + 1; }
        setProposal({ dimension: { ...d, key: working.some((x) => x.key === d.key) ? `${d.key}_2` : d.key }, source: "fallback", preview: { sessions: Math.min(500, ds.sessions.length), by_value: by, described_values: d.values.filter((v) => !v.rules?.length).length } });
      }
    } catch (e) { setErr(e instanceof Error ? e.message : "No draft came back."); } finally { setBusy(false); }
  };

  const doPublish = async () => {
    if (!draft) return;
    setBusy(true); setErr(""); setMsg("");
    try {
      if (live) {
        const r = await api<{ version: number; sessions_updated: number; rule_assigned: number; view: ServerView }>("/api/v1/taxonomy/publish", "POST", { backfill_days: Number(backfill) });
        setServer(r.view); setDraft(null);
        setMsg(`Published v${r.version}. ${fmtNum(r.sessions_updated)} stored sessions re-labelled by rule just now${Number(backfill) ? `; agents re-label described values over the last ${backfill} days as they run.` : "; described values apply to new sessions."}`);
        router.refresh(); // the dataset behind every card now carries the new labels
      } else {
        publishLocal(draft); setDraft(null);
        setMsg(`Published v${version + 1} to the demo org: rule values re-labelled every sample session. Nothing is saved — this is the demo.`);
      }
    } catch (e) { setErr(e instanceof Error ? e.message : "Publishing failed."); } finally { setBusy(false); }
  };

  // counts per value from the loaded sessions (published labels), for the period
  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const s of f.st.sessions) for (const [k, l] of Object.entries(s.labels ?? {})) { const key = `${k}=${l.v ?? ""}`; m.set(key, (m.get(key) ?? 0) + 1); }
    return m;
  }, [f]);
  const custom = working.find((d) => d.key === pick);
  const isPublished = (key: string) => published.some((d) => d.key === key);

  const ss = f.st.sessions;
  const builtIn: Record<string, { name: string; desc: string; card: string; values: { name: string; key: string; def: string; n: number; color?: string }[] }> = {
    intent: { name: "Intent", desc: "What the session was for. One primary intent, plus a share per intent when a session did several things.", card: "one value, with shares", values: [...INTENTS.map((i) => ({ name: i.name, key: i.label, def: i.description, n: ss.filter((s) => s.intent === i.label).length, color: intentColor(i.label) })), { name: "Unlabeled", key: "—", def: "Not classified yet, or classification paused at the monthly limit.", n: ss.filter((s) => !s.intent).length }] },
    work: { name: "Work relatedness", desc: "Whether the session was for work. Personal is recorded only on positive evidence; silence stays unattributed.", card: "one value", values: WORK_KINDS.map((w) => ({ name: w.name, key: w.key, def: w.key === "work" ? "A work repo, org account or mapped project, or the classifier said so." : w.key === "personal" ? "A personal root or account, or positive evidence in the prompts." : "Nothing placed it either way — the honest default.", n: ss.filter((s) => s.work_relatedness === w.key).length })) },
    topics: { name: "Topics", desc: "Up to six short tags per session, written by the classifier. Free-form: they explain spend and never rank people.", card: "many, counted", values: [...ss.flatMap((s) => s.topics).reduce((m, t) => m.set(t, (m.get(t) ?? 0) + 1), new Map<string, number>()).entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([t, n]) => ({ name: t, key: t, def: "", n })) },
  };
  const bi = builtIn[pick];
  const cov = live ? server?.coverage : null;

  return (
    <>
      <Head crumb="Classification" title="Label the work in your own words." sub="Metermark ships intent, work relatedness and topics. Add the dimensions your org already reports on — initiatives, customers, cost centres — and every card counts them." wide />
      <p className="lg-scope"><i />{demo || sample ? "Demo org — edits live in this tab and publish to the sample data only." : canEdit ? `Org schema — applies to everyone in ${ds.org.name}. Owners and admins publish.` : "Org schema — owners and admins edit it; you can see how every session is labelled and correct a label from its record."}</p>

      {canEdit ? (
        <section className="lg-panel lg-describe">
          <div><h3 className="big">Describe the labels you want</h3><p>Say it the way you&apos;d explain it to a new hire. Metermark drafts the dimension, its values and how each is detected — you review it before anything runs.</p></div>
          <textarea value={desc} onChange={(e) => setDesc(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void suggest(); }} rows={3} maxLength={600} className="lg-textarea" aria-label="Describe the classification" placeholder="e.g. Tag each session with the customer it was for — Acme, Globex or Initech — from the repo or ticket, and keep internal work separate." />
          <div className="lg-chips">
            <span className="dim small">Try</span>
            {EXAMPLES.map(([l, t]) => <button key={l} type="button" className="lg-chip" onClick={() => setDesc(t)}>{l}</button>)}
            <button type="button" className="lg-btn accent big push" onClick={() => void suggest()} disabled={busy}>{busy && !proposal ? "Drafting…" : proposal ? "Try again" : "Draft it"}</button>
          </div>
          {proposal ? (
            <div className="lg-proposal">
              <div className="top">
                <div><div className="lg-kvname">Drafted from your description{proposal.source === "fallback" ? " · offline draft" : ""}</div><div className="t"><b>{proposal.dimension.name}</b><span className="mono dim"> {proposal.dimension.key}</span></div><p className="dim small">{proposal.dimension.description}</p></div>
              </div>
              <div className="lg-values">{proposal.dimension.values.map((v) => (
                <div key={v.key} className="row"><div><div className="l1"><span className="name">{v.name}</span><span className="mono dim small">{v.key}</span></div><div className="dim small">{v.description}</div>{v.rules?.length ? <div className="mono dim small">{v.rules.map(ruleText).join(" · ")}</div> : null}</div>
                  <div className="r"><span className={`lg-method ${v.rules?.length ? "rule" : "desc"}`}>{v.rules?.length ? "Rule" : "Described"}</span><b>{v.rules?.length ? fmtNum(proposal.preview.by_value[v.key] ?? 0) : "—"}</b></div></div>
              ))}</div>
              <p className="dim small">Rule values matched {fmtNum(Object.values(proposal.preview.by_value).reduce((a, b) => a + b, 0))} of your last {fmtNum(proposal.preview.sessions)} sessions. {proposal.preview.described_values ? `${proposal.preview.described_values} described value${proposal.preview.described_values === 1 ? " is" : "s are"} matched by the classifier from the prompts, so they label as sessions are classified.` : ""}</p>
              <div className="lg-chips">
                <button type="button" className="lg-btn ink" onClick={() => { void persist([...working, proposal.dimension]); setPick(proposal.dimension.key); setProposal(null); setDesc(""); }}>Add to v{version + 1} draft</button>
                <button type="button" className="lg-link quiet" onClick={() => setProposal(null)}>Discard</button>
                <span className="dim small">You can edit any value after adding it. Nothing is re-labelled until you publish.</span>
              </div>
            </div>
          ) : null}
          {err ? <div className="lg-err small" role="alert">{err}</div> : null}
          {msg ? <div className="lg-ok small" role="status">{msg}</div> : null}
        </section>
      ) : null}

      <section className="lg-install pipeline">
        <div className="lg-panel-h"><h3>Where your schema runs</h3><span className="mono small">rules read metadata · descriptions read a prompt sample, in memory</span></div>
        <div className="grid">{[["01", "on the machine", "Capture", "The agent reads what Claude Code, Codex and Cursor already wrote to disk."], ["02", "your server", "Classify", `The agent sends a short prompt sample. ${ds.classifier.model} answers the built-in labels and your described values, and the sample is dropped.`], ["03", "your server", "Rules", "Rule values are matched on metadata alone — on every upload, and across all history the moment you publish."], ["04", "your server", "Store", "Labels and metadata, about 2 KB a session. No prompt text."], ["05", "dashboards", "Count", "Every card reads the labelled fields, so a new value appears everywhere at once."]].map(([n, w, t, b]) => <div key={n} className={n === "02" || n === "03" ? "hi" : ""}><div className="top"><span>{n}</span><span>{w}</span></div><div className="t">{t}</div><div className="b">{b}</div></div>)}</div>
        <div className="wait"><span>Publishing never means reinstalling — each machine picks the schema up within a day. Backfill re-reads the local logs still on disk; sessions whose logs are gone keep the labels they had.</span></div>
      </section>

      <section className="lg-panel">
        <div className="lg-panel-h">
          <div><div className="lg-kvname">{canEdit ? "Or edit by hand" : "The schema"}</div><h3>Your schema</h3><p className="dim">Every dimension a session is labelled with, and the values each allows.</p></div>
          <span className={`lg-pill ${dirty ? "sulfur" : "good"}`}>{dirty ? `v${version + 1} draft · unpublished` : `v${version} published${(live ? server?.published_at : ds.taxonomy?.published_at) ? ` · ${fmtDate((live ? server?.published_at : ds.taxonomy?.published_at)!)}` : ""}`}</span>
        </div>
        <div className="lg-chips" role="tablist" aria-label="Dimensions">
          {Object.entries(builtIn).map(([k, d]) => <button key={k} type="button" role="tab" aria-selected={pick === k} className={`lg-chip${pick === k ? " on" : ""}`} onClick={() => setPick(k)}>{d.name}<span className="mono dim"> {d.values.length}</span></button>)}
          {working.map((d) => <button key={d.key} type="button" role="tab" aria-selected={pick === d.key} className={`lg-chip${pick === d.key ? " on" : ""}`} onClick={() => setPick(d.key)}>{d.name}<span className="mono dim"> {d.values.length}</span><span className="lg-pill sulfur">{isPublished(d.key) ? "yours" : "draft"}</span></button>)}
          {canEdit ? <NewDimension onCreate={(name) => { const d: Dimension = { key: slug(name), name, description: "", values: [] }; setDraft([...working, d]); setPick(d.key); }} taken={new Set([...working.map((d) => d.key), "intent", "work", "topics"])} /> : null}
        </div>

        {bi ? (
          <>
            <div className="lg-dim"><div><b>{bi.name}</b><span className="mono dim"> built in</span><p className="dim small">{bi.desc}</p></div><div className="small"><span className="dim">Per session</span> {bi.card}</div></div>
            <ValueList rows={bi.values.map((v) => ({ key: v.key, name: v.name, def: v.def, n: v.n, color: v.color }))} />
          </>
        ) : custom ? (
          <CustomDimension d={custom} counts={counts} canEdit={canEdit} published={isPublished(custom.key)}
            onChange={(next) => void persist(working.map((d) => (d.key === custom.key ? next : d)))}
            onRemove={() => { void persist(working.filter((d) => d.key !== custom.key)); setPick("intent"); }}
            cov={cov?.by_dimension[custom.key] ?? null} />
        ) : null}
      </section>

      <div className="lg-pair">
        <section className="lg-panel">
          <h3>Three ways a value gets assigned</h3>
          <div className="lg-ways">{[
            ["Rule", "rule", "Matches session metadata — repo, project, branch, working directory, git remote. Exact, instant, and applied to history on publish.", "repo prefix acme- · branch prefix globex/"],
            ["Described", "desc", "Matched by the classifier against what the person asked for, in memory, when the session is classified.", "“Work for a named customer's escalated issue”"],
            ["Correction", "corr", "A person set it from the session's record. Kept through every re-label, and fed to the classifier as an example.", "Session → How it was labelled → Correct a label"],
          ].map(([n, t, b, e]) => <div key={n} className="row"><span><span className={`lg-method ${t}`}>{n}</span></span><span><span className="b">{b}</span><span className="mono dim small">{e}</span></span></div>)}</div>
          <div className="lg-panel-foot">Below 0.6 confidence a session is left Unassigned rather than guessed. Rules always win over descriptions; corrections win over both.</div>
        </section>
        <section className="lg-panel">
          <h3>Publishing</h3>
          <div className="lg-runs">
            <div className="row"><span className="mono">v{version}</span><span><span>{published.length ? `${published.length} dimension${published.length === 1 ? "" : "s"}: ${published.map((d) => d.name).join(", ")}` : "Built-in labels only"}</span><span className="dim small">{(live ? server?.published_at : ds.taxonomy?.published_at) ? `published ${fmtDate((live ? server?.published_at : ds.taxonomy?.published_at)!)}` : "the default schema"}{(live ? server?.backfill_from : ds.taxonomy?.backfill_from) ? ` · backfill from ${fmtDate((live ? server?.backfill_from : ds.taxonomy?.backfill_from)!)}` : ""}</span></span><span className="lg-pill good">live</span></div>
            {cov ? <div className="row"><span /><span><span>{fmtNum(cov.at_version)} of {fmtNum(cov.sessions)} sessions in the last 90 days are labelled against v{version}</span><span className="dim small">{cov.sessions ? pct(cov.at_version / cov.sessions) : "0%"} · the rest re-label as their agents run, where their logs remain</span></span><span /></div> : null}
            {dirty ? <div className="row"><span className="mono">v{version + 1}</span><span><span>{working.length} dimension{working.length === 1 ? "" : "s"} in the draft</span><span className="dim small">{live && server?.draft_updated_at ? `saved ${fmtDate(server.draft_updated_at)}` : "not published"}</span></span><span className="lg-pill sulfur">draft</span></div> : null}
          </div>
          {canEdit ? (
            <div className="lg-publish">
              <div className="lg-chips"><span className="dim small">Backfill</span><Seg<"0" | "30" | "90"> label="Backfill window" small items={[["New only", "0"], ["30 days", "30"], ["90 days", "90"]]} value={backfill} onChange={setBackfill} />
                <button type="button" className="lg-btn accent" disabled={!dirty || busy} onClick={() => void doPublish()}>{busy && dirty ? "Publishing…" : `Publish v${version + 1}`}</button>
                {dirty ? <button type="button" className="lg-link quiet" onClick={() => void persist(null)}>Discard draft</button> : null}</div>
              <span className="dim small">Rule values re-label every stored session at once. Described values re-label the backfill window as agents run — {Number(backfill) ? "50 sessions a run per machine, counted against your classification quota" : "new sessions only, nothing re-read"}.</span>
            </div>
          ) : <p className="dim small">Owners and admins publish. <button type="button" className="lg-link" onClick={() => go({ v: "sessions" })}>Correct a label from any session →</button></p>}
        </section>
      </div>
    </>
  );
}

function ValueList({ rows }: { rows: { key: string; name: string; def: string; n: number; color?: string; method?: string; rule?: string; action?: React.ReactNode }[] }) {
  const max = Math.max(1, ...rows.map((v) => v.n));
  return (
    <div className="lg-values">
      <div className="row hdr mono dim"><span>Value · what the extractor looks for</span><span>How · sessions</span></div>
      {rows.map((v) => (
        <div key={v.key + v.name} className="row">
          <div><div className="l1">{v.color ? <i style={{ background: v.color }} /> : null}<span className="name">{v.name}</span>{v.key !== v.name ? <span className="mono dim small">{v.key}</span> : null}{v.action}</div>{v.def ? <div className="dim small">{v.def}</div> : null}{v.rule ? <div className="mono dim small">{v.rule}</div> : null}<div className="track"><i style={{ width: `${(v.n / max) * 100}%`, background: v.color ?? "var(--accent)" }} /></div></div>
          <div className="r">{v.method ? <span className={`lg-method ${METHOD_TONE[v.method]}`}>{v.method}</span> : null}<b className={v.n ? "" : "dim"}>{fmtNum(v.n)}</b></div>
        </div>
      ))}
      {!rows.length ? <div className="lg-ledger-empty">No values yet — add the first below.</div> : null}
    </div>
  );
}

function CustomDimension({ d, counts, canEdit, published, onChange, onRemove, cov }: { d: Dimension; counts: Map<string, number>; canEdit: boolean; published: boolean; onChange: (d: Dimension) => void; onRemove: () => void; cov: { assigned: number; rule: number; described: number; correction: number } | null }) {
  const [name, setName] = useState("");
  const [method, setMethod] = useState<"Rule" | "Described">("Rule");
  const [field, setField] = useState<RuleField>("repo");
  const [op, setOp] = useState<RuleOp>("prefix");
  const [value, setValue] = useState("");
  const [description, setDescription] = useState(d.description);
  useEffect(() => { setDescription(d.description); setName(""); setValue(""); }, [d.key]); // eslint-disable-line react-hooks/exhaustive-deps
  const add = () => {
    const n = name.trim(); if (!n) return;
    let key = slug(n), i = 2; while (d.values.some((v) => v.key === key)) key = `${slug(n).slice(0, 28)}_${i++}`;
    const v: DimensionValue = method === "Rule" ? { key, name: n, description: `Sessions where ${field} ${op} ${value.trim()}.`, rules: [{ field, op, value: value.trim() }] } : { key, name: n, description: value.trim() };
    if (!value.trim()) return;
    onChange({ ...d, values: [...d.values, v] }); setName(""); setValue("");
  };
  const unassigned = counts.get(`${d.key}=`) ?? 0;
  return (
    <>
      <div className="lg-dim">
        <div><b>{d.name}</b><span className="mono dim"> {d.key}</span>
          {canEdit ? <input className="lg-input small full" value={description} onChange={(e) => setDescription(e.target.value)} onBlur={() => description !== d.description && onChange({ ...d, description })} placeholder="What this dimension means, in a sentence" aria-label="Dimension description" /> : <p className="dim small">{d.description}</p>}
        </div>
        <div className="small">
          <div><span className="dim">Per session</span> one value</div>
          <div><span className="dim">Feeds</span> Spend by {d.name.toLowerCase()} · {d.name}, value by value</div>
          {cov ? <div><span className="dim">Last 90 days</span> {fmtNum(cov.assigned)} placed · {fmtNum(cov.rule)} rule · {fmtNum(cov.described)} described · {fmtNum(cov.correction)} corrected</div> : null}
          {!published ? <div className="lg-pill sulfur">in the draft — publish to label sessions</div> : null}
          {canEdit ? <button type="button" className="lg-link quiet" onClick={onRemove}>Remove dimension</button> : null}
        </div>
      </div>
      <ValueList rows={[
        ...d.values.map((v) => ({ key: v.key, name: v.name, def: v.description, rule: v.rules?.map(ruleText).join(" · "), n: counts.get(`${d.key}=${v.key}`) ?? 0, method: v.rules?.length ? "Rule" : "Described",
          action: canEdit ? <button type="button" className="lg-round small" aria-label={`Remove ${v.name}`} title="Remove value" onClick={() => onChange({ ...d, values: d.values.filter((x) => x.key !== v.key) })}>×</button> : undefined })),
        ...(published ? [{ key: "_unassigned", name: "Unassigned", def: "No rule matched and no description fit with 0.6 confidence.", n: unassigned, method: "Fallback", color: "var(--mm-unlabeled)" }] : []),
      ]} />
      {canEdit ? (
        <div className="lg-addvalue">
          <b>Add a value to {d.name}</b>
          <div className="grid">
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name, e.g. Enterprise onboarding" aria-label="Value name" className="lg-input" maxLength={60} />
            {method === "Rule" ? (
              <div className="rule">
                <select value={field} onChange={(e) => setField(e.target.value as RuleField)} className="lg-input small" aria-label="Rule field">{RULE_FIELDS.map((x) => <option key={x} value={x}>{x}</option>)}</select>
                <select value={op} onChange={(e) => setOp(e.target.value as RuleOp)} className="lg-input small" aria-label="Rule match">{RULE_OPS.map((x) => <option key={x} value={x}>{x}</option>)}</select>
                <input value={value} onChange={(e) => setValue(e.target.value)} placeholder={field === "branch" ? "acme/" : field === "remote" ? "github.com/acme/*" : "billing-web"} aria-label="Rule value" className="lg-input small grow" maxLength={200} />
              </div>
            ) : <input value={value} onChange={(e) => setValue(e.target.value)} placeholder="Describe it: work on Acme's onboarding flow or their support tickets" aria-label="Value description" className="lg-input" maxLength={300} />}
          </div>
          <div className="lg-chips">
            <Seg<"Rule" | "Described"> label="Method" small items={[["Rule", "Rule"], ["Described", "Described"]]} value={method} onChange={(m) => { setMethod(m); setValue(""); }} />
            <button type="button" className="lg-btn ink" onClick={add} disabled={!name.trim() || !value.trim()}>Add to draft</button>
            <span className="dim small">{method === "Rule" ? "Matched on session metadata; applied to history the moment you publish." : "Matched by the classifier from the prompts, as sessions are labelled."}</span>
          </div>
        </div>
      ) : null}
    </>
  );
}

function NewDimension({ onCreate, taken }: { onCreate: (name: string) => void; taken: Set<string> }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const clash = name.trim() && taken.has(slug(name));
  if (!open) return <button type="button" className="lg-chip add" onClick={() => setOpen(true)}>+ Dimension</button>;
  return (
    <form className="lg-chips" onSubmit={(e) => { e.preventDefault(); if (name.trim() && !clash) { onCreate(name.trim()); setOpen(false); setName(""); } }}>
      <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Customer" aria-label="New dimension name" className="lg-input small" maxLength={60} />
      <button type="submit" className="lg-btn ink" disabled={!name.trim() || !!clash}>Create</button>
      {clash ? <span className="lg-err small">That name is taken.</span> : null}
    </form>
  );
}
