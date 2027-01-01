"use client";
import { useEffect, useMemo, useState, type DragEvent } from "react";
import { useFirstSyncPoll, useInstallCommands } from "@/components/dashboard/Connect";
import { fmtDate, initials } from "@/lib/dashboard/format";
import { harnessName, intentName } from "@/lib/dashboard/taxonomy";
import { allPeople } from "@/lib/dashboard/person";
import { cardsForPrompt, LIBRARY, libraryFor, place, type CardRef, type Shape, type Span } from "@/lib/ledger/cards";
import { SCOPES, TEMPLATES, type Board, type ViewScope } from "@/lib/ledger/boards";
import { ANSWERS, screenFor, type AnswerKey } from "@/lib/ledger/screens";
import { outcomesOf } from "@/lib/ledger/facts";
import { CardBody, CardView } from "./Card";
import { useLedger } from "./ctx";
import { BasisSeg, Head, PeriodSeg, Seg } from "./Views";

// ---------- people ----------
export function PeopleView() {
  const { ds, f, go } = useLedger();
  const [q, setQ] = useState("");
  const [team, setTeam] = useState("All");
  const rows = useMemo(() => {
    const now = f.st.period.to.getTime();
    const last = new Map<string, string>(), first = new Map<string, string>();
    for (const s of ds.sessions) { const e = (s.user_email ?? "").toLowerCase(); if (!e) continue; if (!last.has(e) || s.started_at > last.get(e)!) last.set(e, s.started_at); if (!first.has(e) || s.started_at < first.get(e)!) first.set(e, s.started_at); }
    return allPeople(ds).map((p) => {
      const e = p.email.toLowerCase();
      const ss = f.st.sessions.filter((s) => (s.user_email ?? "").toLowerCase() === e);
      const l = last.get(e), fs = first.get(e);
      const quietDays = l ? (now - new Date(l).getTime()) / 864e5 : Infinity;
      const status = !l ? "No sessions" : fs && now - new Date(fs).getTime() < 30 * 864e5 ? "New" : quietDays >= 14 ? "Quiet" : quietDays <= 7 ? "Active" : "Idle";
      return { p, e, ss: ss.length, out: ss.reduce((a, s) => a + outcomesOf(s), 0), tools: [...new Set(ss.map((s) => harnessName(s.harness)))], top: ss.length ? intentName(f.st.profiles.find((x) => x.person.email.toLowerCase() === e)?.topIntent ?? null) : null, last: l, status };
    }).sort((a, b) => b.ss - a.ss || a.p.name.localeCompare(b.p.name));
  }, [ds, f]);
  const teams = ["All", ...[...new Set(rows.map((r) => r.p.team).filter((t) => t && t !== "—"))].sort()];
  const needle = q.trim().toLowerCase();
  const shown = rows.filter((r) => (team === "All" || r.p.team === team) && (!needle || [r.p.name, r.p.email, r.p.team, r.tools.join(" ")].join(" ").toLowerCase().includes(needle)));
  const tone: Record<string, string> = { Active: "good", New: "accent", Quiet: "warn", Idle: "", "No sessions": "" };
  return (
    <>
      <Head crumb="People · admin" title="Everyone's week, one click deep." sub="Open anyone to see their week the way they see it — minus their habit scores, which stay with them." right={<PeriodSeg />} />
      <section className="lg-panel">
        <div className="lg-filters bare">
          <div className="row">
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a person, team or tool" aria-label="Search people" className="lg-input grow" />
            <div className="lg-chips">{teams.map((t) => <button key={t} type="button" className={`lg-chip${team === t ? " on" : ""}`} onClick={() => setTeam(t)}>{t}</button>)}</div>
          </div>
        </div>
        <div className="lg-people">
          {shown.map((r) => (
            <button key={r.e} type="button" className="row" onClick={() => go({ v: "person", email: r.e })}>
              <span className="ini" aria-hidden="true">{initials(r.p.name)}</span>
              <span className="who"><span className="l1"><span className="name">{r.p.name}</span><span className={`lg-pill ${tone[r.status]}`}>{r.status}</span></span><span className="sub">{[r.p.team !== "—" ? r.p.team : null, r.tools.join(", ") || null, r.top ? `mostly ${r.top.toLowerCase()}` : null].filter(Boolean).join(" · ")}</span></span>
              <span className="nums"><span><b>{r.out}</b> <span className="dim">finished ·</span> <b>{r.ss}</b> <span className="dim">sessions</span></span><span className="dim small">{r.last ? `last active ${fmtDate(r.last)}` : "never synced"}</span></span>
            </button>
          ))}
          {!shown.length ? <div className="lg-ledger-empty">Nobody matches.</div> : null}
        </div>
        <div className="lg-panel-foot">{shown.length} of {rows.length} people · numbers for the {f.st.period.label.toLowerCase()}</div>
      </section>
    </>
  );
}

// ---------- builder ----------
const SHAPES: { n: string; shape: Exclude<Shape, "verdict">; name: string; use: string; fields: string }[] = [
  { n: "02", shape: "figure", name: "Figure", use: "One number a person could repeat from memory, with its direction of travel.", fields: "any metadata or derived metric · delta" },
  { n: "03", shape: "trend", name: "Trend", use: "The same number over time. Columns for counts, a line for rates. Never more than two series.", fields: "bucketed metric · 7 to 90 days" },
  { n: "04", shape: "split", name: "Split", use: "Part to whole as labelled rows, not a stacked bar — so every share stays readable.", fields: "intent · model tier · vendor · work relatedness" },
  { n: "05", shape: "roster", name: "Roster", use: "A ranked list with one bar-backed number. People, teams, topics, projects.", fields: "any group · one ranking metric" },
  { n: "06", shape: "receipt", name: "Receipt", use: "Itemized lines that add to a total. The one place monospace carries meaning.", fields: "intent or topic × cost or time" },
  { n: "07", shape: "habits", name: "Habits", use: "The five-habit rubric against a cohort median. Shown to the person, never as a leaderboard.", fields: "practice.* · cohort median" },
  { n: "08", shape: "grid", name: "Calendar", use: "Day by hour. Shape, not precision — for finding rhythms.", fields: "started_at · spend" },
  { n: "09", shape: "note", name: "Note", use: "Prose. The honest gaps, the week in a sentence, anything a chart would overstate.", fields: "written from the period's numbers" },
  { n: "10", shape: "records", name: "Records", use: "The session list. Always one click away, never the first thing you see.", fields: "sessions · label · every metadata field" },
  { n: "—", shape: "stored", name: "Stored", use: "A checklist of what is and is not kept. The privacy receipt in its plainest form.", fields: "the record schema" },
];
const SIZES: [string, Span, string][] = [["⅓", 4, "One third"], ["½", 6, "Half"], ["⅔", 8, "Two thirds"], ["1", 12, "Full width"]];
const DEFAULT_SUB = "Built from your data. Rearrange, resize, then save.";

export function BuilderView({ keyName }: { keyName: string | null }) {
  const L = useLedger();
  const { ctx, views, saveView, sharedViews, go, f, basis, me } = L;
  const initial = useMemo<Board>(() => {
    const saved = keyName ? views.find((v) => v.id === keyName) : null;
    if (saved) return { title: saved.title, sub: saved.sub, cards: saved.cards };
    const t = TEMPLATES.find((x) => x.key === keyName);
    if (t) return t.board;
    if (keyName?.startsWith("answer:")) { const k = keyName.slice(7) as AnswerKey; const s = screenFor(k, f, basis, me); return { title: s.question, sub: "Started from the answer screen. Add, remove, resize, then save it as your own.", cards: s.cards }; }
    return TEMPLATES.find((x) => x.key === "staff")!.board;
  }, [keyName, views]); // eslint-disable-line react-hooks/exhaustive-deps
  const [board, setBoard] = useState<Board>(initial);
  const [prompt, setPrompt] = useState("");
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState("");
  const [shape, setShape] = useState<Exclude<Shape, "verdict"> | null>(null);
  const [drag, setDrag] = useState<{ from: number | null; over: number | null }>({ from: null, over: null });
  const savedView = keyName ? views.find((v) => v.id === keyName) ?? null : null;
  const [scope, setScope] = useState<ViewScope>("me");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => { setBoard(initial); setEditing(false); setSaving(false); setErr(""); setScope(savedView?.scope ?? "me"); }, [initial]); // eslint-disable-line react-hooks/exhaustive-deps
  const isSaved = !!savedView;
  const canUpdate = !!savedView?.canEdit;

  const build = () => { if (!prompt.trim()) return; setBoard({ title: prompt.trim(), sub: DEFAULT_SUB, cards: cardsForPrompt(prompt, ctx) }); };
  const placed = place(board.cards, ctx);
  const refIndex = (i: number) => board.cards.indexOf(placed[i].ref);
  const mutate = (fn: (cs: CardRef[]) => CardRef[]) => setBoard((b) => ({ ...b, cards: fn([...b.cards]) }));
  const onDrop = (i: number) => (e: DragEvent) => {
    e.preventDefault();
    const from = drag.from; setDrag({ from: null, over: null });
    if (from == null || from === i) return;
    mutate((cs) => { const a = refIndex(from), b = refIndex(i); const [m] = cs.splice(a, 1); cs.splice(b, 0, m); return cs; });
  };
  const doSave = async (asCopy = false) => {
    setBusy(true); setErr("");
    try {
      const v = await saveView({ ...board, title: name.trim() || board.title }, scope, canUpdate && !asCopy ? savedView!.id : undefined);
      setSaving(false); go({ v: "build", key: v.id });
    } catch (e) { setErr(e instanceof Error ? e.message : "The view was not saved."); } finally { setBusy(false); }
  };
  const present = new Set(board.cards.map((c) => c.id));
  const library = libraryFor(ctx);
  const choices = shape ? library.filter((d) => d.shape === shape && !present.has(d.id) && place([{ id: d.id }], ctx).length) : [];
  const templateKey = keyName && !isSaved ? keyName : null;

  return (
    <>
      <Head crumb="Build a view" title="Describe the dashboard you want." sub="Plain words. Metermark assembles it from the cards it knows, using only what your data can honestly answer." />
      <section className="lg-panel">
        <form className="lg-prompt" onSubmit={(e) => { e.preventDefault(); build(); }}>
          <input value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="e.g. A weekly view for my staff meeting: what shipped, what it cost, who needs help" aria-label="Describe the dashboard you want" className="lg-input grow big" />
          <button type="submit" className="lg-btn accent big">Build it</button>
        </form>
        <div className="lg-builder-opts">
          {f.seat ? <><span className="dim small">Cost basis</span><BasisSeg small /></> : null}
          <span className="dim small">Period</span><PeriodSeg small />
          <span className="dim small">Or start from</span>
          {TEMPLATES.map((t) => <button key={t.key} type="button" className={`lg-chip${templateKey === t.key ? " on" : ""}`} onClick={() => go({ v: "build", key: t.key })}>{t.name}</button>)}
          {ANSWERS.filter((a) => a.key !== "you" || me).map((a) => <button key={a.key} type="button" className={`lg-chip${templateKey === `answer:${a.key}` ? " on" : ""}`} onClick={() => go({ v: "build", key: `answer:${a.key}` })}>{a.label}</button>)}
        </div>
      </section>
      <div className="lg-boardhead">
        <div><h2>{board.title}</h2><p>{board.sub}{savedView && !savedView.mine ? ` Shared by ${savedView.owner?.name ?? savedView.owner?.email ?? "a teammate"} with ${savedView.scope === "team" ? savedView.team ?? "their team" : "the org"}.` : ""}</p></div>
        <div className="act">
          <button type="button" className={`lg-btn outline${editing ? " on" : ""}`} onClick={() => { setEditing(!editing); setShape(null); }}>{editing ? "Done" : "Rearrange"}</button>
          <button type="button" className="lg-btn outline" onClick={() => { setSaving(!saving); setName(board.title); }}>{canUpdate ? "Save changes" : isSaved ? "Save a copy" : sharedViews ? "Save & share" : "Save view"}</button>
        </div>
      </div>
      {saving ? (
        <form className="lg-savebar" onSubmit={(e) => { e.preventDefault(); void doSave(); }}>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name this view" aria-label="View name" className="lg-input grow" maxLength={120} />
          {sharedViews ? <Seg<ViewScope> label="Who can open it" items={SCOPES.map(([l, v]) => [l, v] as [string, ViewScope])} value={scope} onChange={setScope} /> : null}
          <button type="submit" className="lg-btn ink" disabled={busy}>{busy ? "Saving…" : canUpdate ? "Save changes" : "Save"}</button>
          {canUpdate ? <button type="button" className="lg-btn outline" disabled={busy} onClick={() => void doSave(true)}>Save as new</button> : null}
          <span className="dim small">{err ? <span className="lg-err">{err}</span> : sharedViews ? SCOPES.find((x) => x[1] === scope)![2] : "Saved in this browser and listed in the rail."} It re-reads the live numbers every time it opens.</span>
        </form>
      ) : null}
      <div className="lg-board">
        {placed.map((p, i) => (
          <div key={`${p.def.id}-${i}`} className={`lg-dnd${drag.from === i ? " dragging" : ""}${drag.over === i && drag.from !== i ? " over" : ""}`} style={{ ["--sp" as string]: p.span }}
            draggable={editing} onDragStart={(e) => { setDrag({ from: i, over: null }); e.dataTransfer.effectAllowed = "move"; try { e.dataTransfer.setData("text/plain", String(i)); } catch { /* ignore */ } }}
            onDragOver={(e) => { if (!editing) return; e.preventDefault(); if (drag.over !== i) setDrag((d) => ({ ...d, over: i })); }} onDrop={onDrop(i)} onDragEnd={() => setDrag({ from: null, over: null })}>
            <CardView p={p} controls={editing ? (
              <div className="lg-edit">
                <span className="grip">⠿ drag</span>
                <div className="r">
                  <div className="lg-seg tiny" role="group" aria-label="Width">{SIZES.map(([l, sp, title]) => <button key={sp} type="button" title={title} aria-pressed={p.span === sp} onClick={() => mutate((cs) => { const j = refIndex(i); cs[j] = { ...cs[j], span: sp }; return cs; })}>{l}</button>)}</div>
                  <button type="button" className="lg-round small" aria-label="Remove card" title="Remove card" onClick={() => mutate((cs) => { cs.splice(refIndex(i), 1); return cs; })}>×</button>
                </div>
              </div>
            ) : undefined} />
          </div>
        ))}
      </div>
      {!placed.length ? <div className="lg-empty">No card here has data for this period. Try another period, or add cards below.</div> : null}
      {editing ? (
        <section className="lg-panel">
          <div className="lg-panel-h"><h3>Add a card</h3><span className="lg-tag plain">{SHAPES.length} shapes · {library.length} cards</span></div>
          <div className="lg-chips">{SHAPES.map((s) => <button key={s.shape} type="button" className={`lg-chip${shape === s.shape ? " on" : ""}`} onClick={() => setShape(shape === s.shape ? null : s.shape)}><span className="mono dim">{s.n}</span> {s.name}</button>)}</div>
          {shape ? <div className="lg-chips">{choices.length ? choices.map((d) => <button key={d.id} type="button" className="lg-chip add" onClick={() => mutate((cs) => [...cs, { id: d.id }])}>+ {d.title}<span className="dim"> · {d.group}</span></button>) : <span className="dim small">Every {shape} card with data is already on the board.</span>}</div> : null}
        </section>
      ) : null}
    </>
  );
}

// ---------- the vocabulary ----------
export function VocabularyView() {
  const { ctx, f, basis, me } = useLedger();
  const s = screenFor("adoption", f, basis, me);
  return (
    <>
      <Head crumb="The vocabulary" title="Ten shapes, one grammar." sub={`Every view here — the answers, the templates, anything a person describes — is built from these shapes and a library of ${LIBRARY.length} cards. New data earns a new shape only when none of these can carry it.`} />
      <div className="lg-prims">
        <section className="lg-panel">
          <div className="lg-prim-h"><span className="mono dim">01</span><h3>Verdict</h3></div>
          <p className="dim">The answer to the screen&apos;s question, in a sentence, with a status. Every answer opens with one.</p>
          <div className="demo"><div className={`lg-status ${s.tone}`}><i />{s.status}</div><p className="small">{s.verdict}</p></div>
          <div className="mono dim fields">one sentence · status · one chart · three facts</div>
        </section>
        {SHAPES.map((sh) => {
          const d = LIBRARY.find((x) => x.shape === sh.shape && place([{ id: x.id }], ctx).length);
          const card = d ? place([{ id: d.id }], ctx)[0].card : null;
          return (
            <section key={sh.shape} className="lg-panel">
              <div className="lg-prim-h"><span className="mono dim">{sh.n}</span><h3>{sh.name}</h3></div>
              <p className="dim">{sh.use}</p>
              <div className="demo">{card ? <div className="lg-mini"><div className="small strong">{card.title}</div><CardBody card={card} /></div> : <span className="dim small">No data this period.</span>}</div>
              <div className="mono dim fields">{sh.fields} · {LIBRARY.filter((x) => x.shape === sh.shape).length} cards</div>
            </section>
          );
        })}
      </div>
    </>
  );
}

// ---------- get started ----------
export function SetupView({ orgName, live }: { orgName: string; live: boolean }) {
  const { go, admin } = useLedger();
  const polls = useFirstSyncPoll(live);
  const install = useInstallCommands();
  const [copied, setCopied] = useState(false);
  const copy = async () => { try { await navigator.clipboard.writeText(install.unix); setCopied(true); window.setTimeout(() => setCopied(false), 1600); } catch { /* the command is selectable text */ } };
  const steps = [
    { n: "1", title: "Install on one machine", body: "Start with your own laptop. Roll out to everyone later with the fleet guide, or connect the org taps.", status: live ? "Waiting" : "Done", cls: live ? "warn pulse" : "good" },
    { n: "2", title: "First sessions land", body: "Usually within two minutes. History already on disk is imported too, so the answers start full.", status: live ? "Next" : "Done", cls: live ? "" : "good" },
    { n: "3", title: "Make the labels yours", body: "Optional. See how every session is labelled, and correct any label from its record.", status: "Any time", cls: "", action: "Open classification", go: () => go({ v: "labels" }) },
  ];
  const previews: [AnswerKey | "people", string, string, string][] = [
    ["adoption", "Is adoption healthy?", "Who's active, who stalled, and how deeply each band uses it.", "needs · installs"],
    ["cost", "What did it cost?", "Seat and metered spend side by side, per commit and PR, per team.", "needs · installs"],
    ["mix", "What did it buy?", "Work mix by intent, topics moving, and what the sessions produced.", "needs · installs"],
    [admin ? "people" : "you", admin ? "Anyone's week" : "Your week", admin ? "Open any profile and see their week as they see it, minus their habits." : "Agent time bought, prompt by prompt, and five habits against your team.", "needs · installs"],
  ];
  return (
    <>
      <Head crumb="Get started" title="See what AI is actually producing." sub={`Metermark measures AI-assisted work across Claude Code, Codex and Cursor — who uses it, what it costs, and what came out of it — without keeping a single prompt.${live ? ` ${orgName} has no sessions yet: three steps to the first answer.` : ""}`} />
      <section className="lg-steps">
        {steps.map((s) => (
          <div key={s.n} className="step">
            <div className="top"><span className={`num${s.cls.includes("good") ? " done" : s.n === "1" && live ? " now" : ""}`}>{s.n}</span><span className={`st ${s.cls}`}><i />{s.status}</span></div>
            <div className="t">{s.title}</div><div className="b">{s.body}</div>
            {s.action ? <button type="button" className="lg-link" onClick={s.go}>{s.action} →</button> : null}
          </div>
        ))}
      </section>
      <section className="lg-install">
        <div className="cmd"><code>{install.unix}</code><button type="button" onClick={copy} aria-live="polite">{copied ? "Copied" : "Copy"}</button></div>
        <div className="grid">
          {[["01", "Installs", "Drops the agent into your home folder and verifies it. No sudo."], ["02", "Connects", "Asks for an API key from Settings, once; it lives in a 0600 file."], ["03", "Imports", "Reads what Claude Code, Codex and Cursor already wrote to disk."], ["04", "Keeps going", "Syncs every 15 minutes: labels and numbers, never a transcript."]].map(([n, t, b]) => <div key={n}><div className="n">{n}</div><div className="t">{t}</div><div className="b">{b}</div></div>)}
        </div>
        <div className="wait">
          <i className={live ? "pulse" : ""} />
          <span>{live ? `Listening for the first session. This page fills itself in — you can close it${polls ? ` (checked ${polls}×)` : ""}.` : "Already syncing. Run the same command on any other machine to add it."} Windows: <code>{install.windows}</code> · <a href="/docs/self-install">self-install guide</a> · <a href="/docs/mdm">fleet deployment</a></span>
        </div>
      </section>
      <div className="lg-sechead"><h2>What it answers once it&apos;s running</h2><p>Each is a view you can open now{live ? ", filled with a demo org" : ""}.</p></div>
      <div className="lg-previews">
        {previews.map(([k, q, body, needs]) => (
          <button key={q} type="button" className="lg-preview" onClick={() => go(k === "people" ? { v: "people" } : { v: "answer", key: k })}>
            <span className="q">{q}</span><span className="b">{body}</span><span className="f"><span className="mono dim">{needs}</span><span className="lg-link">{live ? "See sample →" : "Open →"}</span></span>
          </button>
        ))}
      </div>
      <div className="lg-pair">
        <section className="lg-panel">
          <h3>What lands in the store</h3>
          <div className="lg-stored">{[
            [true, "When each session ran, how long, and how many turns"], [true, "Tool, model, tokens and list-equivalent cost"], [true, "Repo, branch, project, and the file types touched"],
            [true, "An eight-word label, up to six topic tags, and one intent"], [false, "Prompts, replies, tool output, diffs — never"], [false, "Names, emails, secrets or URLs inside a label — never"],
          ].map(([ok, t]) => <div key={String(t)} className="row"><span className={ok ? "ok" : "no"}>{ok ? "✓" : "×"}</span><span>{t}</span></div>)}</div>
          <div className="lg-panel-foot">About 2 KB a session. To label a session, the agent sends a short sample of its prompts to this server, which passes it to the model it is set up with and keeps only the labels.</div>
        </section>
        {admin ? (
          <section className="lg-panel">
            <h3>Or connect the org taps</h3>
            <p className="dim">Vendor admin APIs give you everyone at once, without touching a laptop — activity and vendor dollars, but no sense of what the work was.</p>
            <div className="lg-taps">{[["Claude Code Analytics API", "Per-user daily sessions, lines, commits, PRs and tool accept rates."], ["Cursor Admin API", "Per-user daily requests, tabs, accepts and billed cents. Content-blind by design."], ["GitHub Copilot Metrics API", "Activity only — no content path exists on any Copilot surface."]].map(([n, t]) => <div key={n} className="tap"><span><b>{n}</b><span className="dim small">{t}</span></span><a className="lg-btn outline small" href="/docs/deploy">Setup guide</a></div>)}</div>
            <div className="lg-panel-foot">Codex has no admin API yet.</div>
          </section>
        ) : (
          <section className="lg-panel">
            <h3>Just you, for now</h3>
            <p className="dim">Everything here works for one person: your week, your records, your own labels.</p>
          </section>
        )}
      </div>
    </>
  );
}

export { Seg };
