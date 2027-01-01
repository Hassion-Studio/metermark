"use client";
import type { ReactNode } from "react";
import { BrandIcon } from "@/components/BrandIcon";
import { fmtSigned, initials } from "@/lib/dashboard/format";

/** Which table a card reads from. Anything that mixes both must show both. Each pill carries exactly one accent. */
export type SourceBadge = "sessions" | "usage_days" | "fixture" | "future" | "config" | "demo" | "plain";

const BADGE: Record<SourceBadge, { cls: string; text: string; dot: boolean }> = {
  sessions: { cls: "mm-badge-sessions", text: "sessions · local", dot: true },
  usage_days: { cls: "mm-badge-org", text: "usage_days · admin API", dot: true },
  fixture: { cls: "mm-badge-fixture", text: "fixture", dot: true },
  future: { cls: "mm-badge-future", text: "future", dot: false },
  config: { cls: "mm-badge-config", text: "config", dot: true },
  demo: { cls: "mm-badge-demo", text: "demo", dot: true },
  plain: { cls: "", text: "", dot: false },
};

export function Badge({ kind, text }: { kind: SourceBadge; text?: string }) {
  const b = BADGE[kind];
  return <span className={`mm-badge ${b.cls}`}>{b.dot ? <i /> : null}{text ?? b.text}</span>;
}

export function Card({ title, sub, badges, children, className = "", id, foot, empty }: { title: ReactNode; sub?: ReactNode; badges?: ReactNode; children?: ReactNode; className?: string; id?: string; foot?: ReactNode; empty?: boolean }) {
  return (
    <section className={`mm-card ${empty ? "mm-empty" : ""} ${className}`} id={id} aria-label={typeof title === "string" ? title : undefined}>
      <header className="mm-card-head">
        <div><h3>{title}</h3>{sub ? <p>{sub}</p> : null}</div>
        {badges ? <div className="mm-badges">{badges}</div> : null}
      </header>
      {children}
      {foot ? <footer className="mm-card-foot">{foot}</footer> : null}
    </section>
  );
}

/** The build roadmap rendered in place: what this tile needs before it hydrates. */
export function Wire({ what, children }: { what: string; children?: ReactNode }) {
  return (
    <div className="mm-wire"><b>wire this</b><span>{what}{children}</span></div>
  );
}

export function SectionHead({ n, title, lede, id }: { n: string; title: string; lede?: ReactNode; id: string }) {
  return (
    <div className="mm-sec-head" id={id}>
      <div className="mm-sec-title"><span className="mm-sec-n">{n}</span><h2>{title}</h2></div>
      {lede ? <p>{lede}</p> : null}
    </div>
  );
}

/** Signed delta with an arrow glyph so direction never rides on color alone. `goodUp` says which direction is good. */
export function Delta({ value, goodUp = true, digits = 0, suffix = "%", label }: { value: number | null; goodUp?: boolean; digits?: number; suffix?: string; label?: string }) {
  if (value == null || !Number.isFinite(value)) return <span className="delta muted">—</span>;
  const good = value === 0 ? null : goodUp ? value > 0 : value < 0;
  const cls = good == null ? "muted" : good ? "pos" : "neg";
  const arrow = value > 0 ? "↑" : value < 0 ? "↓" : "→";
  return <span className={`delta ${cls}`} title={label}>{arrow} {fmtSigned(value, digits, suffix)}{label ? <span className="muted"> {label}</span> : null}</span>;
}

export function Avatar({ name, size = 28 }: { name: string; size?: number }) {
  return <span className="mm-avatar" style={{ width: size, height: size, fontSize: size * 0.38 }} aria-hidden="true">{initials(name)}</span>;
}

const HARNESS_ICON: Record<string, "claudecode" | "cursor" | "codex" | "openai" | "copilot" | "claude" | "geminicli" | "windsurf" | "anthropic"> = {
  "claude-code": "claudecode", cursor: "cursor", "cursor-cli": "cursor", codex: "codex", chatgpt: "openai", copilot: "copilot", "claude-desktop": "claude", "gemini-cli": "geminicli", windsurf: "windsurf",
};
export function HarnessIcon({ harness, size = 14 }: { harness: string; size?: number }) {
  const key = HARNESS_ICON[harness];
  return key ? <BrandIcon name={key} size={size} /> : null;
}
