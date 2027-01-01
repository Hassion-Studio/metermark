"use client";
import { Wordmark } from "@/components/Logo";
import { useDash } from "./ctx";
import { fmtLedger, fmtNum, fmtPct, fmtSigned } from "@/lib/dashboard/format";
import { harnessName } from "@/lib/dashboard/taxonomy";

const SHOW = 7;

/** The signature view: this period's spend itemized by intent, typeset as a receipt. */
export function Receipt() {
  const { st, ds, filter } = useDash();
  const r = st.receipt;
  const top = r.items.slice(0, SHOW);
  const rest = r.items.slice(SHOW);
  const restCost = rest.reduce((a, i) => a + i.cost, 0), restSessions = rest.reduce((a, i) => a + i.sessions, 0);
  const delta = r.prevTotal ? ((r.total - r.prevTotal) / r.prevTotal) * 100 : null;
  const basisTotal = r.basis.list + r.basis.partial || 1;
  const printed = new Date(ds.generated_at);
  return (
    <section className="mm-card mm-receipt-card" aria-label="Spend receipt">
      <div className="mm-receipt">
        <div className="mm-receipt-head">
          <div className="mm-brand"><Wordmark size={20} /></div>
          <div className="mm-receipt-meta">Receipt · {ds.org.name}<br />{st.period.label}</div>
        </div>
        <div className="mm-receipt-title">What the tokens bought</div>
        {top.map((it) => (
          <div key={it.key} className="mm-rline" role="button" tabIndex={0} onClick={() => filter({ intent: it.key })} onKeyDown={(e) => e.key === "Enter" && filter({ intent: it.key })} title="Filter the session table to this intent">
            <span className="lbl"><i style={{ "--c": it.color } as React.CSSProperties} />{it.name}<span className="qty">×{it.sessions}</span></span>
            <span className="dots" />
            <span className="amt">{fmtLedger(it.cost)}</span>
          </div>
        ))}
        {rest.length ? (
          <div className="mm-rline sub" role="button" tabIndex={0} title={rest.map((i) => `${i.name} ${fmtLedger(i.cost)}`).join(" · ")}>
            <span className="lbl">Other work<span className="qty">{rest.length} intents · ×{restSessions}</span></span><span className="dots" /><span className="amt">{fmtLedger(restCost)}</span>
          </div>
        ) : null}
        <div className="mm-rline sub" role="button" tabIndex={0} onClick={() => filter({ work: "personal" })} onKeyDown={(e) => e.key === "Enter" && filter({ work: "personal" })}>
          <span className="lbl">Personal<span className="qty">×{r.personal.sessions}</span></span><span className="dots" /><span className="amt">{fmtLedger(r.personal.cost)}</span>
        </div>
        {r.unlabeled.sessions ? (
          <div className="mm-rline sub" role="button" tabIndex={0} onClick={() => filter({ unlabeled: true })} onKeyDown={(e) => e.key === "Enter" && filter({ unlabeled: true })}>
            <span className="lbl">Unlabeled<span className="qty">×{r.unlabeled.sessions} · not classified yet</span></span><span className="dots" /><span className="amt">{fmtLedger(r.unlabeled.cost)}</span>
          </div>
        ) : null}
        <div className="mm-rtotal">
          <span className="lbl">Total<br /><span className="mm-rdelta">{delta == null ? "no prior period" : `${fmtSigned(delta)} vs prior ${st.period.days} days`}</span></span>
          <span className="big">{fmtLedger(r.total)}</span>
        </div>
        <div className="mm-rline sub wrap" style={{ cursor: "default", marginTop: 6 }}>
          <span className="lbl">{fmtNum(r.sessions)} sessions · {r.people} people</span><span className="dots" /><span className="amt" style={{ fontSize: 11 }}>{r.tools.map(harnessName).join(" · ")}</span>
        </div>
        <div className="mm-rfoot">
          <span><b>Cost basis</b> {fmtPct(r.basis.list / basisTotal)} list-equivalent · {fmtPct(r.basis.partial / basisTotal)} partial (sampled tokens){r.basis.unpricedSessions ? ` · ${r.basis.unpricedSessions} sessions unpriced` : ""} · vendor-actual dollars live in the org tier</span>
          <span><b>Prompts stored</b> 0 · labels computed at the edge by {ds.classifier.model}, content discarded</span>
          <span><b>Printed</b> {printed.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })} · every timestamp local</span>
        </div>
      </div>
    </section>
  );
}
