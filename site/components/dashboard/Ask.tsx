"use client";
import { useState } from "react";
import { useDash } from "./ctx";
import { Badge, Card } from "./ui";
import { askDemo, CATALOGUE, fmtCell, type NlqAnswer } from "@/lib/dashboard/nlq";

/** "Ask your usage anything." The demo answers a fixed catalogue and always shows the SQL it would run. */
export function Ask() {
  const { st, ds } = useDash();
  const [q, setQ] = useState("");
  const [a, setA] = useState<NlqAnswer | null>(null);
  const ask = (question: string) => { const t = question.trim(); if (!t) return; setQ(t); setA(askDemo(t, st, ds)); };
  return (
    <Card title="Ask your usage anything" sub="A question becomes one read-only SELECT over the session store. The SQL is always shown, so finance and engineering argue about the same number." badges={<><Badge kind="sessions" /><Badge kind="demo" text="demo: fixed catalogue" /></>} className="mm-ask-card">
      <form className="mm-ask" onSubmit={(e) => { e.preventDefault(); ask(q); }}>
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="e.g. Which team spends the most on research?" aria-label="Question" />
        <button type="submit" className="mm-btn mm-btn-primary">Ask</button>
      </form>
      <div className="mm-examples">{CATALOGUE.map((c) => <button key={c.q} type="button" onClick={() => ask(c.q)}>{c.q}</button>)}</div>
      {a ? (
        a.matched ? (
          <div className="mm-answer">
            <div className="small ink2">{a.explanation} <span className="muted">· {a.rows.length} rows · {a.ms < 1 ? "<1" : a.ms.toFixed(0)} ms</span></div>
            <div className="mm-scroll">
              <table className="mm-table">
                <thead><tr>{a.columns.map((c) => <th key={c} className={typeof a.rows[0]?.[a.columns.indexOf(c)] === "number" ? "num" : ""}>{c}</th>)}</tr></thead>
                <tbody>{a.rows.map((r, i) => <tr key={i}>{r.map((v, j) => <td key={j} className={typeof v === "number" ? "num" : ""}>{fmtCell(v, a.columns[j])}</td>)}</tr>)}</tbody>
              </table>
            </div>
            <details open><summary>SQL the product runs</summary><pre className="mm-sql">{a.sql}</pre></details>
          </div>
        ) : (
          <div className="mm-wire"><b>demo limit</b><span>The product sends this to the query model and runs the SELECT it writes on a read-only connection. The demo has no model behind it, so pick one of the questions above, or ask about projects, intents, commits per dollar, subagents, daily spend, cache, teams, or vendor drift.</span></div>
        )
      ) : null}
    </Card>
  );
}
