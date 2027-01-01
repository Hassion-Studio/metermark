"use client";
import { useEffect, useMemo, useState } from "react";
import { applyFilters, type Filters } from "@/components/dashboard/ctx";
import { DOW, fmtBytes, fmtDate, fmtDateTime, fmtDur, fmtHour, fmtHrs, fmtLedger, fmtNum, fmtUsd } from "@/lib/dashboard/format";
import { INTENTS, WORK_KINDS, harnessName, intentColor, intentName, vendorName } from "@/lib/dashboard/taxonomy";
import { shortModel, tierOf } from "@/lib/dashboard/pricing";
import type { SessionRecord } from "@/lib/dashboard/types";
import { countsOutcomes, KINDS, kindCount, needsReview, outcomesOf } from "@/lib/ledger/facts";
import { pct, sessionValue, whenLabel } from "@/lib/ledger/cards";
import { ruleMatches } from "@metermark/core/dimensions";
import { useLedger } from "./ctx";
import { Head, PeriodSeg } from "./Views";

const PAGE = 20;
type Sort = "new" | "cost" | "time" | "out" | "conf";
const SORTS: [Sort, string][] = [["new", "Newest first"], ["cost", "Most expensive"], ["time", "Longest"], ["out", "Most outcomes"], ["conf", "Least confident"]];
const where = (s: SessionRecord) => [s.project ?? s.repo ?? "—", s.git_branch].filter(Boolean).join(" · ");

/** The session ledger. It drops columns by its own width (container queries), never the window's. */
export function LedgerTable({ rows, title, onAll, total, empty }: { rows: SessionRecord[]; title?: string; onAll?: () => void; total?: number; empty?: string }) {
  const { f, basis, go, admin } = useLedger();
  const plan = basis === "plan" && !!f.seat;
  const solo = !admin;
  return (
    <section className="lg-ledger" data-solo={solo ? "1" : "0"}>
      {title ? <div className="lg-ledger-title"><h3>{title}</h3>{onAll ? <button type="button" className="lg-link" onClick={onAll}>Open the full ledger · {fmtNum(total ?? 0)} →</button> : null}</div> : null}
      <div className="lrow hdr">
        <span data-col="when">When</span><span data-col="session">Session</span><span data-col="person">Person</span><span data-col="tool">Tool</span><span data-col="intent">Intent</span><span data-col="init">Project</span><span data-col="time" className="num">Agent</span><span data-col="cost" className="num">{plan ? "Plan" : "Cost"}</span><span data-col="out" className="num">Out</span>
      </div>
      {rows.map((s) => {
        const p = f.personByEmail.get((s.user_email ?? "").toLowerCase());
        const agent = s.active_ms ? fmtHrs(s.active_ms) : fmtDur(s.duration_s);
        return (
          <button key={s.session_id} type="button" className="lrow" onClick={() => go({ v: "session", id: s.session_id })}>
            <span data-col="when" className="mono dim">{whenLabel(s.started_at)}</span>
            <span data-col="session" className="sess">
              <span className="l1"><span className="label">{s.label ?? "Unlabeled session"}</span>{needsReview(s) ? <span className="lg-pill warn">review</span> : null}</span>
              <span className="where mono dim">{where(s)}</span>
              <span data-col="narrowmeta" className="dim">{whenLabel(s.started_at)}{solo ? "" : ` · ${p?.name ?? s.user_email ?? "—"}`} · {agent}</span>
            </span>
            <span data-col="person" className="person">{p?.name ?? s.user_email ?? "—"}<span className="dim">{p?.team ?? s.team ?? ""}</span></span>
            <span data-col="tool" className="dim">{harnessName(s.harness)}</span>
            <span data-col="intent" className="intent"><i style={{ background: intentColor(s.intent) }} /><span>{intentName(s.intent)}</span></span>
            <span data-col="init" className="dim ell">{s.project ?? "—"}</span>
            <span data-col="time" className="num">{agent}</span>
            <span data-col="cost" className="num strong">{sessionValue(s, f, plan ? "plan" : "api")}</span>
            <span data-col="out" className="num">{outcomesOf(s)}</span>
          </button>
        );
      })}
      {!rows.length ? <div className="lg-ledger-empty">{empty ?? "No sessions in this period."}</div> : null}
    </section>
  );
}

export function SessionsView() {
  const { f, basis, filters, setFilters, admin, ds } = useLedger();
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<Sort>("new");
  const [review, setReview] = useState(false);
  const [page, setPage] = useState(0);
  useEffect(() => setPage(0), [q, sort, review, filters, f]);
  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const base = applyFilters(f.st.sessions, filters).filter((s) => (!review || needsReview(s)) && (!needle || [s.label, s.project, s.repo, s.git_branch, s.user_email, f.personByEmail.get((s.user_email ?? "").toLowerCase())?.name, s.topics.join(" ")].join(" ").toLowerCase().includes(needle)));
    const by: Record<Sort, ((a: SessionRecord, b: SessionRecord) => number) | null> = { new: null, cost: (a, b) => b.cost_usd - a.cost_usd, time: (a, b) => b.active_ms - a.active_ms, out: (a, b) => outcomesOf(b) - outcomesOf(a), conf: (a, b) => (a.classifier_confidence ?? -1) - (b.classifier_confidence ?? -1) };
    return by[sort] ? [...base].sort(by[sort]!) : base;
  }, [f, filters, q, sort, review]);
  const pages = Math.max(1, Math.ceil(list.length / PAGE));
  const pg = Math.min(page, pages - 1);
  const set = (k: keyof Filters, v: string) => { const n = { ...filters } as Record<string, unknown>; if (v) n[k] = v; else delete n[k]; setFilters(n as Filters); };
  const drop = (...ks: (keyof Filters)[]) => { const n = { ...filters }; for (const k of ks) delete n[k]; setFilters(n); };
  const chips: [(keyof Filters)[], string][] = [];
  if (filters.project) chips.push([["project"], `project: ${filters.project}`]);
  if (filters.topic) chips.push([["topic"], `topic: ${filters.topic}`]);
  if (filters.source) chips.push([["source"], `source: ${filters.source}`]);
  if (filters.vendor) chips.push([["vendor"], `vendor: ${vendorName(filters.vendor)}`]);
  if (filters.model) chips.push([["model"], `model: ${shortModel(filters.model)}`]);
  if (filters.tier) chips.push([["tier"], `tier: ${filters.tier}`]);
  if (filters.work) chips.push([["work"], `kind: ${filters.work}`]);
  if (filters.basis) chips.push([["basis"], `basis: ${filters.basis}`]);
  if (filters.unlabeled) chips.push([["unlabeled"], "unlabeled only"]);
  if (filters.label) { const [k, v] = filters.label.split("="); const d = ds.taxonomy?.dimensions.find((x) => x.key === k); chips.push([["label"], `${d?.name ?? k}: ${v ? d?.values.find((x) => x.key === v)?.name ?? v : "unassigned"}`]); }
  if (filters.dow != null) chips.push([["dow", "hour"], `${DOW[filters.dow]}${filters.hour != null ? ` ${fmtHour(filters.hour)}` : ""}`]);
  if (filters.from) chips.push([["from", "to"], `${fmtDate(filters.from)} → ${filters.to ? fmtDate(filters.to) : "now"}`]);
  const any = q || review || Object.keys(filters).length > 0;
  const hours = list.reduce((a, s) => a + s.active_ms, 0);
  const plan = basis === "plan" && !!f.seat;
  const people = useMemo(() => [...new Set(f.st.sessions.map((s) => (s.user_email ?? "").toLowerCase()).filter(Boolean))].map((e) => ({ e, name: f.personByEmail.get(e)?.name ?? e })).sort((a, b) => a.name.localeCompare(b.name)), [f]);
  return (
    <>
      <Head crumb="Sessions" title="Every session, indexed." wide
        sub={`${admin ? `Every session anyone at ${ds.org.name} ran` : "Every session you ran"} in the ${f.st.period.label.toLowerCase()}, across every tool — one row each, labels and metadata only. Open any row to see exactly what is stored and to correct a label.`}
        right={<div className="lg-facts inline">{[
          ["Sessions", fmtNum(list.length)], ["Agent hours", (hours / 3.6e6).toFixed(1)],
          [plan ? "Outcomes" : "Cost", plan ? fmtNum(list.reduce((a, s) => a + outcomesOf(s), 0)) : fmtUsd(list.reduce((a, s) => a + s.cost_usd, 0))],
          ["Labelled", list.length ? pct(list.filter((s) => s.intent).length / list.length) : "—"],
        ].map(([k, v]) => <div key={k}><div className="k">{k}</div><div className="v">{v}</div></div>)}</div>} />
      <section className="lg-filters">
        <div className="row">
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search sessions, projects, people, topics" aria-label="Search sessions" className="lg-input grow" />
          <select value={sort} onChange={(e) => setSort(e.target.value as Sort)} aria-label="Sort" className="lg-input">{SORTS.map(([v, n]) => <option key={v} value={v}>{n}</option>)}</select>
          <PeriodSeg small />
        </div>
        <div className="row">
          <div className="lg-seg small" role="group" aria-label="Tool">
            {["", ...ds.org.tools].map((t) => <button key={t || "all"} type="button" aria-pressed={(filters.harness ?? "") === t} onClick={() => set("harness", t)}>{t ? harnessName(t) : "All"}</button>)}
          </div>
          <select value={filters.intent ?? ""} onChange={(e) => set("intent", e.target.value)} aria-label="Intent" className="lg-input small"><option value="">Any intent</option>{INTENTS.map((i) => <option key={i.label} value={i.label}>{i.name}</option>)}</select>
          {admin ? <select value={filters.person ?? ""} onChange={(e) => set("person", e.target.value)} aria-label="Person" className="lg-input small"><option value="">Everyone</option>{people.map((p) => <option key={p.e} value={f.st.sessions.find((s) => (s.user_email ?? "").toLowerCase() === p.e)?.user_email ?? p.e}>{p.name}</option>)}</select> : null}
          <button type="button" className={`lg-chip${review ? " on warn" : ""}`} onClick={() => setReview(!review)}>Needs review · {fmtNum(f.st.sessions.filter(needsReview).length)}</button>
          {chips.map(([ks, label]) => <span key={label} className="lg-chip on">{label}<button type="button" aria-label={`Remove ${label}`} onClick={() => drop(...ks)}>×</button></span>)}
          {any ? <button type="button" className="lg-link" onClick={() => { setQ(""); setReview(false); setFilters({}); }}>Clear</button> : null}
        </div>
      </section>
      <LedgerTable rows={list.slice(pg * PAGE, pg * PAGE + PAGE)} empty="No sessions match these filters." />
      <div className="lg-pager">
        <span>{list.length ? `${pg * PAGE + 1}–${Math.min(list.length, (pg + 1) * PAGE)} of ${fmtNum(list.length)}` : "0 sessions"}</span>
        <div><button type="button" className="lg-btn outline small" disabled={pg === 0} onClick={() => setPage(pg - 1)}>← Newer</button><button type="button" className="lg-btn outline small" disabled={pg >= pages - 1} onClick={() => setPage(pg + 1)}>Older →</button></div>
      </div>
    </>
  );
}

/** "3 commits · 1 PR · 2 documents" — the kinds a session finished, largest first. */
const kindList = (s: SessionRecord) => KINDS.map((k) => [k, kindCount(s, k.key)] as const).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${k.name.split(" ")[0].toLowerCase()}`).join(" · ");

/** The design's session shape: one lane for prompts and one per busy tool, each tick an event at its offset. Timing only. */
function ShapeLanes({ s, who }: { s: SessionRecord; who: string }) {
  const t = s.timeline;
  if (!t) return null;
  const end = Math.max(1, s.duration_s, ...t.prompts, ...Object.values(t.tools).flat());
  const lanes: { name: string; count: number; marks: number[]; color: string }[] = [
    { name: who, count: s.human_turns || t.prompts.length, marks: t.prompts, color: "var(--ink)" },
    ...Object.entries(t.tools).map(([name, marks], i) => ({ name, count: name === "other" ? marks.length : s.tools[name] ?? marks.length, marks, color: ["var(--accent)", "var(--mm-s3)", "var(--mm-s4)", "var(--mm-s5)", "var(--mm-s2)", "var(--mm-other)"][i % 6] })),
  ];
  const clock = (sec: number) => `${Math.floor(sec / 3600)}:${String(Math.floor((sec % 3600) / 60)).padStart(2, "0")}`;
  return (
    <div className="lg-lanes">
      {lanes.map((l) => (
        <div key={l.name} className="lane">
          <span className="name"><span className="mono">{l.name}</span> <span className="dim mono">{l.name === who ? l.count : `×${l.count}`}</span></span>
          <div className="track">{l.marks.map((m, i) => <i key={i} style={{ left: `${Math.min(99.5, (m / end) * 100)}%`, background: l.color }} />)}</div>
        </div>
      ))}
      <div className="lane axis"><span /><div className="ticks mono"><span>0:00</span><span>{clock(end / 2)}</span><span>{clock(end)}</span></div></div>
    </div>
  );
}

const METHOD: Record<string, string> = { Rule: "rule", Described: "desc", Fallback: "fall", Counted: "fall", Correction: "corr" };

export function SessionView({ id }: { id: string }) {
  const { ds, f, basis, go, correct, filters, admin } = useLedger();
  const s = ds.sessions.find((x) => x.session_id === id);
  const [open, setOpen] = useState(false);
  const [intent, setIntent] = useState("");
  const [work, setWork] = useState("");
  const [note, setNote] = useState("");
  const [msg, setMsg] = useState("");
  const [dimFix, setDimFix] = useState<Record<string, string>>({});
  useEffect(() => { setOpen(false); setIntent(""); setWork(""); setNote(""); setMsg(""); setDimFix({}); }, [id]);
  const dims = ds.taxonomy?.dimensions ?? [];
  const list = useMemo(() => applyFilters(f.st.sessions, filters), [f, filters]);
  if (!s) return <div className="lg-empty">That session is not in this org's ledger. <button type="button" className="lg-link" onClick={() => go({ v: "sessions" })}>All sessions</button></div>;
  const i = list.findIndex((x) => x.session_id === id);
  const prev = i > 0 ? list[i - 1] : null, next = i >= 0 && i < list.length - 1 ? list[i + 1] : null;
  const p = f.personByEmail.get((s.user_email ?? "").toLowerCase());
  const who = admin ? `${p?.name ?? s.user_email ?? "—"}${p ? ` · ${p.team}` : ""}` : "You";
  const plan = basis === "plan" && f.seat?.perSeat.get(s.harness) && !["api-key", "bedrock", "vertex", "foundry"].includes(s.auth_mode);
  const seatPrice = f.seat?.perSeat.get(s.harness);
  const tools = Object.entries(s.tools).sort((a, b) => b[1] - a[1]);
  const toolTop = Math.max(1, ...tools.map(([, n]) => n));
  const models = Object.entries(s.models).sort((a, b) => b[1].cost_usd - a[1].cost_usd);
  const conf = s.classifier_confidence != null ? pct(s.classifier_confidence) : null;
  const workMethod = !s.work_relatedness ? "Fallback" : s.work_basis === "correction" ? "Correction" : s.work_basis && s.work_basis !== "model" ? "Rule" : "Described";
  const labels: { k: string; v: string; how: string; m: string }[] = [
    { k: "Intent", v: intentName(s.intent), m: s.intent ? "Described" : "Fallback", how: s.intent ? `${conf ? `confidence ${conf} · ` : ""}${s.intents.map((x) => `${intentName(x.label)} ${pct(x.share)}`).join(" · ") || "single intent"}` : "not classified yet" },
    { k: "Work relatedness", v: s.work_relatedness ? s.work_relatedness[0].toUpperCase() + s.work_relatedness.slice(1) : "Unattributed", m: workMethod, how: s.work_basis ? `${s.work_basis}${s.work_confidence != null ? ` · ${pct(s.work_confidence)} confidence` : ""}` : "no evidence either way" },
    { k: "Project", v: s.project ?? "Unmapped", m: s.project ? "Rule" : "Fallback", how: s.project ? `mapped from ${s.repo ?? s.cwd ?? "the working directory"}` : "no mapping rule matched" },
    { k: "Topics", v: s.topics.length ? s.topics.join(" · ") : "—", m: s.topics.length ? "Described" : "Fallback", how: "written by the classifier" },
    ...dims.map((d) => {
      const l = s.labels?.[d.key];
      const value = l?.v ? d.values.find((v) => v.key === l.v) : null;
      const rule = value?.rules?.find((r) => ruleMatches(r, s));
      const m = l?.m === "rule" ? "Rule" : l?.m === "described" ? "Described" : l?.m === "correction" ? "Correction" : "Fallback";
      const how = l?.m === "rule" ? (rule ? `${rule.field} ${rule.op} ${rule.value}` : "matched a rule") : l?.m === "described" ? `matched “${value?.description ?? ""}”${l.c != null ? ` · confidence ${pct(l.c)}` : ""}` : l?.m === "correction" ? "set by a person; kept through every re-label" : s.taxonomy_version == null ? "not labelled against your schema yet" : "no rule matched and no description fit";
      return { k: d.name, v: value?.name ?? "Unassigned", m, how };
    }),
    { k: "Outcomes", v: kindList(s) || "nothing finished", m: "Counted", how: countsOutcomes(s) ? "from git, the files it wrote, the commands it ran and the tools it called" : "git only — this agent predates counting other kinds" },
  ];
  const save = () => {
    const changes: ["intent" | "work_relatedness", string][] = [];
    if (intent && intent !== s.intent) changes.push(["intent", intent]);
    if (work && work !== s.work_relatedness) changes.push(["work_relatedness", work]);
    const dimChanges = Object.entries(dimFix).filter(([k, v]) => v && v !== (s.labels?.[k]?.v ?? "unassigned")).map(([k, v]) => [`label:${k}`, v] as const);
    for (const [fl, v] of changes) correct(s.session_id, fl, v, note || null);
    for (const [fl, v] of dimChanges) correct(s.session_id, fl, v, note || null);
    changes.push(...(dimChanges as unknown as ["intent", string][]));
    setMsg(changes.length ? "Saved. Stored as a correction and used as a labelled example on the next classify run." : "Nothing changed.");
  };
  const related = ds.sessions.filter((x) => x.project && x.project === s.project && x.session_id !== s.session_id).sort((a, b) => (a.started_at < b.started_at ? 1 : -1)).slice(0, 4);
  const bytes = new Blob([JSON.stringify(s)]).size;
  const groups: { name: string; rows: [string, string][] }[] = [
    { name: "Who", rows: [["Person", who], ...(admin ? [["Email", s.user_email ?? "—"] as [string, string]] : [])] },
    { name: "When", rows: [["Started", fmtDateTime(s.started_at)], ["Duration", `${fmtDur(s.duration_s)} wall · ${fmtHrs(s.active_ms)} agent active`], ["Turns", `${s.human_turns} human · ${s.assistant_turns} assistant · ${s.api_requests} API requests`]] },
    { name: "Where", rows: [["Tool", `${harnessName(s.harness)} ${s.app_version ?? ""} · ${s.surface} · ${s.auth_mode} · ${vendorName(s.vendor)}`], ["Project", s.project ?? "—"], ["Workspace", [s.repo, s.git_branch].filter(Boolean).join(" · ") || "—"], ["File types", Object.entries(s.languages).map(([k, v]) => `${k} ×${v}`).join(", ") || "—"]] },
    { name: "What", rows: [
      ["Basis", seatPrice && !["api-key", "bedrock", "vertex", "foundry"].includes(s.auth_mode) ? "subscription seat — the dollar figure is what this would have cost metered, not money paid" : s.auth_mode === "api-key" ? "API key · metered — real money, billed per token" : `${s.cost_basis} pricing`],
      ["Spend", s.cost_basis === "unpriced" ? "unpriced" : `${fmtLedger(s.cost_usd)} (${s.cost_basis})${seatPrice ? ` · ${((s.cost_usd / seatPrice) * 100).toFixed(1)}% of a ${fmtUsd(seatPrice)}/mo seat` : ""}`],
      ["Models", models.map(([m, u]) => `${shortModel(m)} (${tierOf(m)}) · ${fmtLedger(u.cost_usd)} · ${u.requests} req`).join("; ") || "—"],
      ["Tokens", `${fmtNum(s.input_tokens)} in · ${fmtNum(s.output_tokens)} out · ${fmtNum(s.cache_write_tokens)} cache write · ${fmtNum(s.cache_read_tokens)} cache read`],
      ...(s.subagent_count ? [["Subagents", `${s.subagent_count} · ${fmtLedger(s.subagent_cost_usd)} delegated`] as [string, string]] : []),
    ] },
    { name: "Derived at the edge", rows: [["Label", s.label ?? "—"], ["Classifier", `${s.classifier_model ?? "—"}${s.classified_at ? ` · ${fmtDateTime(s.classified_at)}` : ""} · ${s.semantic_coverage} coverage`]] },
    { name: "What came out", rows: [["Git", `${s.commits} commits · ${s.pushes} pushes · ${s.prs} PRs`], ["Beyond git", KINDS.filter((k) => !k.git && kindCount(s, k.key)).map((k) => `${kindCount(s, k.key)} ${k.name.toLowerCase()}`).join(" · ") || (countsOutcomes(s) ? "none" : "not counted by this agent")], ["Edits", `${s.files_edited} files · +${fmtNum(s.lines_added)} / −${fmtNum(s.lines_removed)} lines`]] },
  ];
  return (
    <>
      <div className="lg-sessnav">
        <button type="button" className="lg-link quiet" onClick={() => go({ v: "sessions" })}>← All sessions</button>
        <div>
          {i >= 0 ? <span className="mono dim">{i + 1} of {fmtNum(list.length)}</span> : null}
          <button type="button" className="lg-round" aria-label="Newer session" disabled={!prev} onClick={() => prev && go({ v: "session", id: prev.session_id })}>↑</button>
          <button type="button" className="lg-round" aria-label="Older session" disabled={!next} onClick={() => next && go({ v: "session", id: next.session_id })}>↓</button>
        </div>
      </div>
      <div className="lg-sesshead">
        <div className="badges">{[s.source, `${s.semantic_coverage} coverage`, `${s.cost_basis} basis`].map((b) => <span key={b} className="lg-tag">{b}</span>)}</div>
        <h1 className="lg-h1">{s.label ?? (s.intent ? intentName(s.intent) : "Unlabeled session")}</h1>
        <p className="lg-lede">{who} · {s.project ?? s.repo ?? "no project"} · {fmtDateTime(s.started_at)} · {harnessName(s.harness)}</p>
        <div className="mono dim small wrap">{s.session_id}</div>
      </div>
      <section className="lg-figs small">
        {[
          ["Agent time", fmtHrs(s.active_ms), `of ${fmtDur(s.duration_s)} wall clock`],
          ["Turns", String(s.human_turns), `${s.assistant_turns} assistant · ${s.api_requests} API requests`],
          plan ? ["Plan use", sessionValue(s, f, "plan"), `of a monthly seat · ${fmtUsd(s.cost_usd, { cents: true })} metered-equivalent`] : ["Cost", s.cost_basis === "unpriced" ? "—" : fmtUsd(s.cost_usd, { cents: true }), `${s.cost_basis} · ${s.auth_mode}`],
          ["Outcomes", String(outcomesOf(s)), kindList(s) || "nothing finished"],
          ["Changed", `${s.files_edited} files`, `+${fmtNum(s.lines_added)} / −${fmtNum(s.lines_removed)} lines`],
          ["Confidence", conf ?? "—", conf ? "the classifier's own confidence" : "waiting on classification"],
        ].map(([k, v, n]) => <div key={k} className="fig"><div className="k">{k}</div><div className="v">{v}</div><div className="n">{n}</div></div>)}
      </section>
      <div className="lg-pair wide">
        <section className="lg-panel">
          {s.timeline ? (
            <>
              <div className="lg-panel-h"><div><h3>Session shape</h3><p>{fmtNum(s.human_turns)} prompts and {fmtNum(s.tool_calls)} tool calls across {fmtDur(s.duration_s)}. Each tick is one event.</p></div><span className="lg-tag plain">timing only · no prompt text exists</span></div>
              <ShapeLanes s={s} who={admin ? (p?.name.split(" ")[0] ?? "Prompts") : "You"} />
            </>
          ) : (
            <>
              <div className="lg-panel-h"><div><h3>Where the agent&apos;s calls went</h3><p>{tools.length ? `${fmtNum(s.tool_calls)} tool calls across ${tools.length} tools, ${fmtNum(s.human_turns)} prompts. ${s.source === "cursor-cli-local" ? "Cursor CLI transcripts carry no timestamps, so there is no timeline." : "No timeline: this agent predates recording one."}` : "This tap reports no tool events."}</p></div><span className="lg-tag plain">counts only · no content</span></div>
              <div className="lg-bars">{tools.slice(0, 8).map(([k, n]) => <div key={k} className="row"><div><div className="name mono">{k}</div><div className="track"><i style={{ width: `${(n / toolTop) * 100}%` }} /></div></div><b>{fmtNum(n)}</b></div>)}</div>
            </>
          )}
        </section>
        <div className="lg-stack">
          <section className="lg-panel">
            <div className="lg-panel-h"><h3>How it was labelled</h3><button type="button" className="lg-link" onClick={() => { setOpen(!open); setMsg(""); }}>{open ? "Close" : "Correct a label"}</button></div>
            <div className="lg-labels">{labels.map((r) => <div key={r.k} className="row"><span className="k">{r.k}</span><span className="v">{r.v}<span className="how mono">{r.how}</span></span><span className={`lg-method ${METHOD[r.m]}`}>{r.m}</span></div>)}</div>
            {open ? (
              <div className="lg-fix">
                <p>Stored as a correction and fed to the classifier as a labelled example on its next run. Missing the right value? <button type="button" className="lg-link" onClick={() => go({ v: "labels" })}>See the schema</button></p>
                <div className="grid">
                  <select value={intent} onChange={(e) => { setIntent(e.target.value); setMsg(""); }} aria-label="Intent" className="lg-input"><option value="">{s.intent ? "Keep current intent" : "(unlabeled)"}</option>{INTENTS.map((x) => <option key={x.label} value={x.label}>{x.name}</option>)}</select>
                  <select value={work} onChange={(e) => { setWork(e.target.value); setMsg(""); }} aria-label="Work relatedness" className="lg-input"><option value="">{s.work_relatedness ? "Keep current kind" : "(unlabeled)"}</option>{WORK_KINDS.map((w) => <option key={w.key} value={w.key}>{w.name}</option>)}</select>
                  {dims.map((d) => (
                    <select key={d.key} value={dimFix[d.key] ?? ""} onChange={(e) => { setDimFix({ ...dimFix, [d.key]: e.target.value }); setMsg(""); }} aria-label={d.name} className="lg-input">
                      <option value="">{`Keep current ${d.name.toLowerCase()}`}</option>
                      {d.values.map((v) => <option key={v.key} value={v.key}>{v.name}</option>)}
                      <option value="unassigned">Unassigned</option>
                    </select>
                  ))}
                  <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Why? (e.g. skunkworks, not personal)" aria-label="Note" className="lg-input full" />
                </div>
                <div className="act"><button type="button" className="lg-btn ink" onClick={save}>Save correction</button><span className="ok" role="status">{msg}</span></div>
              </div>
            ) : null}
          </section>
          {related.length ? (
            <section className="lg-panel">
              <h3>Also on {s.project}</h3>
              <div className="lg-related">{related.map((x) => <button key={x.session_id} type="button" className="row" onClick={() => go({ v: "session", id: x.session_id })}><span><span className="label">{x.label ?? "Unlabeled session"}</span><span className="dim small">{fmtDate(x.started_at)}{admin ? ` · ${f.personByEmail.get((x.user_email ?? "").toLowerCase())?.name ?? x.user_email ?? ""}` : ""} · {fmtHrs(x.active_ms)}</span></span><b>{sessionValue(x, f, basis)}</b></button>)}</div>
            </section>
          ) : null}
        </div>
      </div>
      <section className="lg-panel">
        <div className="lg-panel-h"><h3>The stored record</h3><span className="dim small">{fmtBytes(bytes)} · every field Metermark keeps for this session</span></div>
        <div className="lg-kvgroups">
          {groups.map((g) => <div key={g.name}><div className="lg-kvname">{g.name}</div>{g.rows.map(([k, v]) => <div key={k} className="lg-kv"><span className="k">{k}</span><span className="v">{v}</span></div>)}</div>)}
        </div>
        <details><summary className="dim small">Raw JSON — no prompt text anywhere in it</summary><pre className="lg-pre">{JSON.stringify(s, null, 2)}</pre></details>
      </section>
    </>
  );
}
