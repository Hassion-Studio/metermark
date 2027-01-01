"use client";
import { useEffect, useMemo, useState } from "react";
import { applyFilters, useDash, type Filters } from "./ctx";
import { Badge, Card, HarnessIcon } from "./ui";
import { DOW, fmtDate, fmtDur, fmtHour, fmtHrs, fmtLedger, fmtNum, fmtTime, fmtUsd, fmtDateTime } from "@/lib/dashboard/format";
import { INTENTS, WORK_KINDS, harnessName, intentColor, intentName, vendorName } from "@/lib/dashboard/taxonomy";
import { shortModel, tierOf } from "@/lib/dashboard/pricing";
import type { SessionRecord } from "@/lib/dashboard/types";
import { personHref } from "@/lib/dashboard/person";

type SortKey = "started_at" | "harness" | "project" | "label" | "intent" | "work_relatedness" | "primary_model" | "cost_usd" | "active_ms" | "human_turns" | "lines_added" | "commits" | "user_email";
const NUMERIC: SortKey[] = ["cost_usd", "active_ms", "human_turns", "lines_added", "commits", "started_at"];

/** One record per session across every tool; every chart click lands here. */
export function SessionsPanel() {
  const { st, ds, filters, setFilters, openSession } = useDash();
  const [sort, setSort] = useState<{ k: SortKey; d: 1 | -1 }>({ k: "started_at", d: -1 });
  const [limit, setLimit] = useState(150);
  useEffect(() => setLimit(150), [filters, st.period.key]);
  const rows = useMemo(() => {
    const r = applyFilters(st.sessions, filters);
    return r.sort((a, b) => { const x = a[sort.k] ?? "", y = b[sort.k] ?? ""; return (x > y ? 1 : x < y ? -1 : 0) * sort.d; });
  }, [st.sessions, filters, sort]);
  const total = rows.reduce((a, r) => a + r.cost_usd, 0);
  const people = useMemo(() => new Map(ds.people.map((p) => [p.email, p.name])), [ds.people]);
  const set = (k: keyof Filters, v: string) => { const f = { ...filters }; if (v) (f as Record<string, unknown>)[k] = v; else delete f[k]; setFilters(f); };
  const drop = (k: keyof Filters) => { const f = { ...filters }; delete f[k]; setFilters(f); };
  const th = (k: SortKey, label: string, num = false) => <th className={num ? "num" : ""} onClick={() => setSort((s) => ({ k, d: s.k === k ? (s.d === 1 ? -1 : 1) : NUMERIC.includes(k) ? -1 : 1 }))}>{label}{sort.k === k ? (sort.d < 0 ? " ↓" : " ↑") : ""}</th>;
  const chips: [keyof Filters, string][] = [];
  if (filters.vendor) chips.push(["vendor", `vendor: ${vendorName(filters.vendor)}`]);
  if (filters.tier) chips.push(["tier", `tier: ${filters.tier}`]);
  if (filters.model) chips.push(["model", `model: ${shortModel(filters.model)}`]);
  if (filters.dow != null) chips.push(["dow", `${DOW[filters.dow]}${filters.hour != null ? ` ${fmtHour(filters.hour)}` : ""}`]);
  if (filters.topic) chips.push(["topic", `topic: ${filters.topic}`]);
  if (filters.source) chips.push(["source", `source: ${filters.source}`]);
  if (filters.basis) chips.push(["basis", `basis: ${filters.basis}`]);
  if (filters.unlabeled) chips.push(["unlabeled", "unlabeled only"]);
  if (filters.from) chips.push(["from", `${fmtDate(filters.from)} → ${filters.to ? fmtDate(filters.to) : "now"}`]);
  const any = Object.keys(filters).length > 0;
  return (
    <Card title="Sessions" sub="One record per session, ~2 KB each, labels only. Click a row for the full record and to correct a label." badges={<Badge kind="sessions" />} id="sessions-card">
      <div className="mm-filters">
        <select value={filters.harness ?? ""} onChange={(e) => set("harness", e.target.value)} aria-label="Tool"><option value="">All tools</option>{ds.org.tools.map((h) => <option key={h} value={h}>{harnessName(h)}</option>)}</select>
        <select value={filters.intent ?? ""} onChange={(e) => set("intent", e.target.value)} aria-label="Intent"><option value="">All intents</option>{INTENTS.map((i) => <option key={i.label} value={i.label}>{i.name}</option>)}</select>
        <select value={filters.project ?? ""} onChange={(e) => set("project", e.target.value)} aria-label="Project"><option value="">All projects</option>{st.dollar.project.map((p) => <option key={p.key} value={p.key}>{p.name}</option>)}</select>
        <select value={filters.work ?? ""} onChange={(e) => set("work", e.target.value)} aria-label="Work relatedness"><option value="">Work & personal</option>{WORK_KINDS.map((w) => <option key={w.key} value={w.key}>{w.name}</option>)}<option value="unlabeled">Unlabeled</option></select>
        <select value={filters.person ?? ""} onChange={(e) => set("person", e.target.value)} aria-label="Person"><option value="">Everyone</option>{[...ds.people].sort((a, b) => a.name.localeCompare(b.name)).map((p) => <option key={p.email} value={p.email}>{p.name}</option>)}</select>
        {chips.map(([k, label]) => <span key={k} className="mm-chip">{label}<button type="button" className="mm-chip-x" aria-label={`Remove ${label}`} onClick={() => { if (k === "dow") { drop("dow"); drop("hour"); } else if (k === "from") { drop("from"); drop("to"); } else drop(k); }}>×</button></span>)}
        {any ? <button type="button" className="mm-btn mm-btn-ghost" style={{ padding: "5px 11px", fontSize: 12 }} onClick={() => setFilters({})}>Clear</button> : null}
        <span className="count num">{fmtNum(rows.length)} sessions · {fmtUsd(total)}</span>
      </div>
      <div className="mm-scroll" style={{ maxHeight: 560, overflowY: "auto" }}>
        <table className="mm-table">
          <thead><tr>{th("started_at", "Date")}{th("harness", "Tool")}{th("user_email", "Person")}{th("project", "Project")}{th("label", "Work")}{th("intent", "Intent")}{th("work_relatedness", "Kind")}{th("primary_model", "Model")}{th("cost_usd", "Spend", true)}{th("active_ms", "Active", true)}{th("human_turns", "Prompts", true)}{th("lines_added", "Δ lines", true)}{th("commits", "Commits", true)}</tr></thead>
          <tbody>
            {rows.slice(0, limit).map((r) => (
              <tr key={r.session_id} className="row" onClick={() => openSession(r.session_id)}>
                <td className="num" style={{ whiteSpace: "nowrap" }}>{fmtDate(r.started_at)} <span className="muted">{fmtTime(r.started_at)}</span></td>
                <td><span className="mm-chip"><HarnessIcon harness={r.harness} size={12} />{harnessName(r.harness)}</span></td>
                <td style={{ whiteSpace: "nowrap" }}>{r.user_email && !ds.demo ? <a href={personHref(r.user_email)} className="mm-person-name" title="Open this person's page" onClick={(e) => e.stopPropagation()}>{people.get(r.user_email) ?? r.user_email}</a> : (people.get(r.user_email ?? "") ?? r.user_email ?? "—")}</td>
                <td>{r.project ?? <span className="muted">—</span>}</td>
                <td className="lbl">{r.label ?? <span className="muted">{r.semantic_coverage === "none" ? "no usage data" : "unlabeled · not classified yet"}</span>}</td>
                <td>{r.intent ? <span className="mm-chip"><i style={{ "--c": intentColor(r.intent) } as React.CSSProperties} />{intentName(r.intent)}</span> : ""}</td>
                <td>{r.work_relatedness ?? ""}</td>
                <td className="muted" style={{ whiteSpace: "nowrap" }}>{shortModel(r.primary_model)}{r.subagent_count ? <span className="muted"> +{r.subagent_count}</span> : null}</td>
                <td className="num">{r.cost_basis === "unpriced" ? <span className="muted">—</span> : fmtUsd(r.cost_usd)}{r.cost_basis === "partial" ? <span className="muted" title="partial: sampled tokens">*</span> : ""}</td>
                <td className="num">{r.active_ms ? fmtHrs(r.active_ms) : <span className="muted">{fmtDur(r.duration_s)}</span>}</td>
                <td className="num">{r.human_turns}</td>
                <td className="num">{r.lines_added || r.lines_removed ? <>+{fmtNum(r.lines_added)}<span className="muted">/−{fmtNum(r.lines_removed)}</span></> : <span className="muted">—</span>}</td>
                <td className="num">{r.commits || <span className="muted">—</span>}</td>
              </tr>
            ))}
            {!rows.length ? <tr><td colSpan={13} className="muted" style={{ textAlign: "center", padding: 28 }}>No sessions match.</td></tr> : null}
          </tbody>
        </table>
      </div>
      <div className="mm-card-foot">
        <span>* partial pricing (sampled tokens) · every timestamp local</span>
        {rows.length > limit ? <button type="button" className="mm-btn mm-btn-ghost" style={{ padding: "5px 11px", fontSize: 12 }} onClick={() => setLimit((l) => l + 200)}>Show {Math.min(200, rows.length - limit)} more</button> : <span>{fmtNum(rows.length)} shown</span>}
      </div>
    </Card>
  );
}

/** The full record, plus the correction affordance: a fixed label becomes a classifier example. */
export function RecordDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const { ds, correct } = useDash();
  const r = ds.sessions.find((s) => s.session_id === id);
  const [intent, setIntent] = useState(r?.intent ?? "");
  const [work, setWork] = useState(r?.work_relatedness ?? "");
  const [note, setNote] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => { setIntent(r?.intent ?? ""); setWork(r?.work_relatedness ?? ""); setNote(""); setMsg(null); }, [id, r?.intent, r?.work_relatedness]);
  useEffect(() => { const k = (e: KeyboardEvent) => e.key === "Escape" && onClose(); window.addEventListener("keydown", k); return () => window.removeEventListener("keydown", k); }, [onClose]);
  if (!r) return null;
  const person = ds.people.find((p) => p.email === r.user_email);
  const models = Object.entries(r.models).sort((a, b) => b[1].cost_usd - a[1].cost_usd);
  const tools = Object.entries(r.tools).sort((a, b) => b[1] - a[1]).slice(0, 10);
  const save = () => {
    const changes: ["intent" | "work_relatedness", string][] = [];
    if (intent && intent !== r.intent) changes.push(["intent", intent]);
    if (work && work !== r.work_relatedness) changes.push(["work_relatedness", work]);
    for (const [f, v] of changes) correct(r.session_id, f, v, note || null);
    setMsg(changes.length ? "Saved. Stored as a correction and injected as an example on the next classify run." : "No change.");
  };
  const bytes = new Blob([JSON.stringify(r)]).size;
  return (
    <>
      <div className="mm-backdrop" onClick={onClose} />
      <aside className="mm-drawer" role="dialog" aria-label="Session record">
        <button type="button" className="mm-iconbtn mm-drawer-close" onClick={onClose} aria-label="Close">×</button>
        <div>
          <div className="mm-badges" style={{ justifyContent: "flex-start", marginBottom: 8 }}><Badge kind="sessions" text={r.source} /><span className="mm-badge">{r.semantic_coverage} coverage</span><span className="mm-badge">{r.cost_basis} basis</span></div>
          <h3>{r.label ?? (r.intent ? intentName(r.intent) : "Unlabeled session")}</h3>
          <div className="small muted num">{r.session_id}</div>
        </div>
        <div className="mm-kv">
          <h4>Who</h4><div>Person</div><div>{person ? `${person.name} · ${person.team}` : r.user_email ?? "—"}<div className="small muted">{r.user_email}</div></div>
          <h4>When</h4><div>Started</div><div>{fmtDateTime(r.started_at)}</div><div>Duration</div><div>{fmtDur(r.duration_s)} wall · {fmtHrs(r.active_ms)} agent active</div><div>Turns</div><div>{r.human_turns} human · {r.assistant_turns} assistant · {r.api_requests} API requests</div>
          <h4>Where</h4><div>Tool</div><div style={{ display: "flex", gap: 6, alignItems: "center" }}><HarnessIcon harness={r.harness} />{harnessName(r.harness)} {r.app_version} · {r.surface} · {r.auth_mode} · {vendorName(r.vendor)}</div>
          <h4>What</h4><div>Spend</div><div>{r.cost_basis === "unpriced" ? "unpriced" : fmtLedger(r.cost_usd)} <span className="muted small">({r.cost_basis === "list" ? "list price" : r.cost_basis === "partial" ? "partial: sampled tokens at list" : "no usage data"})</span>{r.subagent_count ? <div className="small muted">{r.subagent_count} subagents · {fmtLedger(r.subagent_cost_usd)} delegated</div> : null}</div>
          <div>Models</div><div>{models.map(([m, u]) => <div key={m} className="small"><span className="num">{shortModel(m)}</span> <span className="muted">{tierOf(m)}</span> · {fmtLedger(u.cost_usd)} · {u.requests} req · {fmtNum(u.output)} out · {fmtNum(u.cache_read)} cached</div>)}</div>
          <div>Tokens</div><div className="small num">{fmtNum(r.input_tokens)} in · {fmtNum(r.output_tokens)} out · {fmtNum(r.cache_write_tokens)} cache write · {fmtNum(r.cache_read_tokens)} cache read</div>
          <div>Tools</div><div className="small">{tools.length ? tools.map(([k, v]) => `${k} ×${v}`).join(", ") : "—"} <span className="muted">({r.tool_calls} calls)</span></div>
          <h4>Context</h4><div>Project</div><div>{r.project ?? "—"}</div><div>Repo</div><div>{r.repo ?? "—"}{r.git_branch ? <span className="muted"> · {r.git_branch}</span> : null}</div><div>File types</div><div className="small">{Object.entries(r.languages).map(([k, v]) => `${k} ×${v}`).join(", ") || "—"}</div>
          <h4>Derived (edge-computed)</h4><div>Intent mix</div><div>{r.intents.length ? r.intents.map((i) => `${intentName(i.label)} ${Math.round(i.share * 100)}%`).join(" · ") : "—"}</div><div>Topics</div><div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>{r.topics.length ? r.topics.map((t) => <span key={t} className="mm-chip">{t}</span>) : "—"}</div><div>Work-related</div><div>{r.work_relatedness ?? "—"}{r.work_confidence != null ? <span className="muted small"> · {Math.round(r.work_confidence * 100)}% confidence</span> : null}</div><div>Classifier</div><div className="small muted">{r.classifier_model ?? "—"}{r.classified_at ? ` · ${fmtDateTime(r.classified_at)}` : ""} · coverage: {r.semantic_coverage}</div>
          <h4>Outcome</h4><div>Git</div><div>{r.commits} commits · {r.pushes} pushes · {r.prs} PRs</div><div>Edits</div><div>{r.files_edited} files · +{fmtNum(r.lines_added)} / −{fmtNum(r.lines_removed)} lines</div>
        </div>
        <div>
          <h4 className="small muted" style={{ textTransform: "uppercase", letterSpacing: "0.08em", fontSize: 11, fontWeight: 500, marginBottom: 6 }}>Correct a label</h4>
          <p className="small muted" style={{ marginBottom: 8 }}>Corrections are stored in the corrections table and fed to the classifier as examples on the next run. Org-specific accuracy, no central data.</p>
          <div className="mm-correct">
            <select value={intent} onChange={(e) => setIntent(e.target.value)} aria-label="Intent">{!r.intent ? <option value="">(unlabeled)</option> : null}{INTENTS.map((i) => <option key={i.label} value={i.label}>{i.name}</option>)}</select>
            <select value={work} onChange={(e) => setWork(e.target.value)} aria-label="Work relatedness">{!r.work_relatedness ? <option value="">(unlabeled)</option> : null}{WORK_KINDS.map((w) => <option key={w.key} value={w.key}>{w.name}</option>)}</select>
            <input className="full" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Why? (e.g. skunkworks, not personal)" aria-label="Note" />
            <div className="full" style={{ display: "flex", gap: 10, alignItems: "center" }}><button type="button" className="mm-btn mm-btn-primary" onClick={save}>Save correction</button><span className="small muted">{msg}</span></div>
          </div>
        </div>
        <details><summary className="small muted">Raw record ({fmtNum(bytes)} bytes — no prompt text anywhere in it)</summary><pre>{JSON.stringify(r, null, 2)}</pre></details>
      </aside>
    </>
  );
}
