/**
 * The one layout every product email renders through.
 *
 * A template builds an `EmailDoc` — a heading, a lead, and a list of typed blocks — and
 * `renderEmail` turns it into the HTML and the plain-text twin. Nothing in a template writes
 * markup, so every email shares the same type scale, spacing, palette, and footer, and every
 * string that came from a person or a database is escaped in exactly one place.
 *
 * Mail-client rules baked in here, so templates never think about them:
 *   - tables and inline styles only (Outlook, Gmail, Apple Mail, Yahoo all render it the same);
 *   - charts are table cells with background colors, so they survive images-off; the only image
 *     is the PNG mark, and it carries alt text;
 *   - the palette is the site's (indigo on ink) for brand, and the dashboard's validated slots for
 *     data, so a bar in the email matches the same bar on the page it links to;
 *   - a hidden preheader, `color-scheme: light` so dark-mode clients do not invert the card,
 *     a 560px card that collapses its gutters under 600px, tabular numerals for every figure;
 *   - List-Unsubscribe headers (one-click, RFC 8058) whenever the doc carries an unsubscribe URL.
 */
import { appBaseUrl } from "@/lib/urls";
import type { EmailMessage } from "./resend";

// ---------- tokens ----------

export const T = {
  canvas: "#f5f5f7",
  card: "#ffffff",
  line: "#e6e6ea",
  hair: "#f0f0f2",
  track: "#ececf0",
  ink: "#070607",
  ink2: "#3c3c43",
  muted: "#6e6e73",
  faint: "#8e8e93",
  indigo: "#3b3ff2",
  indigoTint: "#eef0ff",
  indigoDeep: "#2a2db8",
  amber: "#b45309",
  amberTint: "#fff4e0",
  red: "#c62828",
  redTint: "#fdecec",
  green: "#0f8a3c",
  codeBg: "#0f0f10",
  codeInk: "#f5f5f7",
  /** The dashboard's categorical slots, in order: blue, orange, teal, violet, yellow, then neutral. */
  slots: ["#2563eb", "#ea580c", "#0d9488", "#7c3aed", "#ca8a04"],
  other: "#a3a3a3",
  font: "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif",
  mono: "'Geist Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
  width: 560,
  pad: 40,
} as const;

/** This server, and the mark it serves. Read per render: the address is configuration. */
export const siteUrl = (): string => appBaseUrl();
export const markUrl = (): string => `${siteUrl()}/brand/mark-512.png`;

// ---------- doc model ----------

export type Tone = "up" | "down" | "flat";

export type Part = string | { text: string; href?: string; bold?: boolean; mono?: boolean };

export type Block =
  | { type: "p"; parts: Part[]; muted?: boolean; small?: boolean }
  | { type: "section"; title: string; aside?: string }
  | { type: "stats"; items: { value: string; label: string; delta?: { text: string; tone: Tone } }[] }
  | { type: "bars"; rows: { label: string; value: string; share: number; color?: string; sub?: string }[] }
  | { type: "habits"; legend: { you: string; top: string }; rows: { name: string; description: string; you: number | null; top: number | null; inverse?: boolean }[] }
  | { type: "people"; rows: { name: string; detail: string; value: string; valueLabel?: string }[] }
  | { type: "kv"; rows: { k: string; v: Part[] }[] }
  | { type: "callout"; title?: string; parts: Part[]; tone?: "indigo" | "amber" | "red" }
  | { type: "code"; text: string; caption?: string }
  | { type: "list"; items: Part[][] }
  | { type: "steps"; items: { title: string; parts: Part[] }[] }
  | { type: "meter"; label: string; value: string; share: number; tone?: "indigo" | "amber" | "red"; sub?: string }
  | { type: "button"; label: string; href: string; secondary?: { label: string; href: string } }
  | { type: "sessions"; rows: { label: string; meta: string; value: string }[] }
  | { type: "spacer"; px?: number };

/** `lead`: mail to someone with no account (the assessment reminders): unsubscribe by signed link, postal address in the footer. */
export type EmailCategory = "transactional" | "recap" | "nudges" | "lead";

export interface EmailDoc {
  /** The catalog kind, e.g. `recap.personal`; lands in the send log and in Resend tags. */
  kind: string;
  category: EmailCategory;
  to: string;
  subject: string;
  /** The first line most clients show after the subject. Plain text, ~90 characters. */
  preheader: string;
  /** Small text at the top right of the card: the email's context ("Weekly recap · Sep 8–14"). */
  eyebrow?: string;
  heading: string;
  lead?: Part[];
  blocks: Block[];
  footer: {
    /** Why this person got the email ("You own the Acme organization on Metermark."). */
    reason: string;
    /** Present on recaps and nudges; drives the footer link and the List-Unsubscribe headers. */
    unsubscribeUrl?: string;
    unsubscribeLabel?: string;
    preferencesUrl?: string;
    /** Commercial mail carries the sender's postal address (CAN-SPAM); from EMAIL_POSTAL_ADDRESS. */
    postalAddress?: string;
  };
  replyTo?: string;
}

// ---------- escaping and formatting ----------

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);
}

/** Only absolute http(s) links and mailto: leave a template; anything else renders as text. */
export function safeHref(href: string): string | null {
  return /^(https?:\/\/|mailto:)/i.test(href.trim()) ? href.trim() : null;
}

const tabular = "font-variant-numeric:tabular-nums;font-feature-settings:'tnum';";
const pct = (share: number) => `${Math.max(0, Math.min(100, Math.round(share * 100)))}%`;
const toneColor = (t: Tone) => (t === "up" ? T.green : t === "down" ? T.red : T.faint);

function parts(ps: Part[]): string {
  return ps
    .map((p) => {
      if (typeof p === "string") return esc(p);
      const inner = p.mono
        ? `<span style="font-family:${T.mono};font-size:13px;background:${T.hair};padding:1px 5px;border-radius:4px;">${esc(p.text)}</span>`
        : p.bold ? `<b style="color:${T.ink};font-weight:600;">${esc(p.text)}</b>` : esc(p.text);
      const href = p.href ? safeHref(p.href) : null;
      return href ? `<a href="${esc(href)}" style="color:${T.indigo};text-decoration:underline;text-underline-offset:2px;">${inner}</a>` : inner;
    })
    .join("");
}

function partsText(ps: Part[]): string {
  return ps
    .map((p) => {
      if (typeof p === "string") return p;
      const href = p.href ? safeHref(p.href) : null;
      return href && href !== p.text ? `${p.text} (${href})` : p.text;
    })
    .join("");
}

function initials(name: string): string {
  const w = name.trim().split(/\s+/).filter(Boolean);
  const s = w.length >= 2 ? w[0][0] + w[w.length - 1][0] : (w[0] ?? "?").slice(0, 2);
  return s.toUpperCase();
}

// ---------- html blocks ----------

const row = (inner: string, pad = `0 ${T.pad}px`) => `<tr><td style="padding:${pad};">${inner}</td></tr>`;
const bar = (share: number, color: string, height = 6) =>
  `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:separate;"><tr><td style="background:${T.track};border-radius:${height / 2}px;height:${height}px;font-size:0;line-height:0;">` +
  `<table role="presentation" width="${pct(share)}" cellspacing="0" cellpadding="0" style="border-collapse:separate;"><tr><td style="background:${color};border-radius:${height / 2}px;height:${height}px;font-size:0;line-height:0;">&nbsp;</td></tr></table>` +
  `</td></tr></table>`;

function htmlBlock(b: Block): string {
  switch (b.type) {
    case "p": {
      const color = b.muted ? T.muted : T.ink2;
      const size = b.small ? 13 : 15;
      return row(`<p style="margin:0;font-size:${size}px;line-height:1.6;color:${color};">${parts(b.parts)}</p>`, `14px ${T.pad}px 0`);
    }
    case "section":
      return row(
        `<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>` +
          `<td style="border-top:1px solid ${T.hair};padding-top:18px;font-size:12px;line-height:1.4;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:${T.faint};">${esc(b.title)}</td>` +
          (b.aside ? `<td align="right" style="border-top:1px solid ${T.hair};padding-top:18px;font-size:12px;line-height:1.4;color:${T.faint};${tabular}">${esc(b.aside)}</td>` : "") +
          `</tr></table>`,
        `28px ${T.pad}px 0`,
      );
    case "stats": {
      const n = Math.max(1, b.items.length);
      const cells = b.items
        .map((it, i) => {
          const delta = it.delta
            ? `<div style="margin-top:4px;font-size:12px;line-height:1.4;font-weight:600;color:${toneColor(it.delta.tone)};${tabular}">${esc(it.delta.text)}</div>`
            : "";
          const border = i > 0 ? `border-left:1px solid ${T.hair};padding-left:16px;` : "";
          return `<td width="${Math.floor(100 / n)}%" valign="top" style="${border}padding-right:12px;">` +
            `<div style="font-size:26px;line-height:1.15;font-weight:700;letter-spacing:-0.4px;color:${T.ink};${tabular}">${esc(it.value)}</div>` +
            `<div style="margin-top:4px;font-size:12px;line-height:1.4;color:${T.muted};">${esc(it.label)}</div>${delta}</td>`;
        })
        .join("");
      return row(`<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>${cells}</tr></table>`, `18px ${T.pad}px 0`);
    }
    case "bars": {
      const rows = b.rows
        .map((r, i) => {
          const color = r.color ?? T.slots[i % T.slots.length];
          const sub = r.sub ? `<span style="color:${T.faint};font-weight:400;"> · ${esc(r.sub)}</span>` : "";
          return `<tr><td style="padding-top:${i === 0 ? 14 : 12}px;">` +
            `<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>` +
            `<td style="font-size:13px;line-height:1.4;color:${T.ink2};font-weight:500;">${esc(r.label)}${sub}</td>` +
            `<td align="right" style="font-size:13px;line-height:1.4;color:${T.ink};font-weight:600;white-space:nowrap;padding-left:12px;${tabular}">${esc(r.value)}</td>` +
            `</tr></table><div style="height:6px;font-size:0;line-height:0;">&nbsp;</div>${bar(r.share, color)}</td></tr>`;
        })
        .join("");
      return row(`<table role="presentation" width="100%" cellspacing="0" cellpadding="0">${rows}</table>`);
    }
    case "habits": {
      const compared = b.rows.some((h) => h.top != null);
      const legend =
        `<table role="presentation" cellspacing="0" cellpadding="0" style="margin-top:14px;"><tr>` +
        `<td style="font-size:12px;line-height:1.4;color:${T.muted};padding-right:14px;"><span style="display:inline-block;width:10px;height:10px;border-radius:5px;background:${T.indigo};vertical-align:-1px;margin-right:6px;"></span>${esc(b.legend.you)}</td>` +
        (compared ? `<td style="font-size:12px;line-height:1.4;color:${T.muted};"><span style="display:inline-block;width:10px;height:10px;border-radius:5px;background:${T.ink};vertical-align:-1px;margin-right:6px;"></span>${esc(b.legend.top)}</td>` : "") +
        `</tr></table>`;
      const rows = b.rows
        .map((h) => {
          const you = h.you == null ? "—" : pct(h.you);
          const top = h.top == null ? null : pct(h.top);
          const inverse = h.inverse ? `<span style="color:${T.faint};font-weight:400;"> · lower is better</span>` : "";
          const figures = `<span style="color:${T.indigo};font-weight:600;">${you}</span>` + (top ? ` &nbsp;·&nbsp; <span style="color:${T.ink};font-weight:600;">${top}</span>` : "");
          const bars = bar(h.you ?? 0, T.indigo, 5) + (h.top == null ? "" : `<div style="height:3px;font-size:0;line-height:0;">&nbsp;</div>${bar(h.top, T.ink, 5)}`);
          return `<tr><td style="padding-top:16px;">` +
            `<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>` +
            `<td style="font-size:13px;line-height:1.4;color:${T.ink};font-weight:600;">${esc(h.name)}${inverse}</td>` +
            `<td align="right" style="font-size:12px;line-height:1.4;color:${T.muted};white-space:nowrap;padding-left:12px;${tabular}">${figures}</td>` +
            `</tr></table>` +
            `<div style="margin-top:2px;font-size:12px;line-height:1.5;color:${T.muted};">${esc(h.description)}</div>` +
            `<div style="height:8px;font-size:0;line-height:0;">&nbsp;</div>${bars}` +
            `</td></tr>`;
        })
        .join("");
      return row(`${legend}<table role="presentation" width="100%" cellspacing="0" cellpadding="0">${rows}</table>`);
    }
    case "people": {
      const rows = b.rows
        .map((p, i) => {
          return `<tr><td style="padding-top:${i === 0 ? 14 : 10}px;">` +
            `<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>` +
            `<td width="36" valign="middle" style="padding-right:12px;"><div style="width:36px;height:36px;border-radius:18px;background:${T.indigoTint};color:${T.indigoDeep};font-size:13px;font-weight:700;line-height:36px;text-align:center;">${esc(initials(p.name))}</div></td>` +
            `<td valign="middle"><div style="font-size:14px;line-height:1.4;color:${T.ink};font-weight:600;">${esc(p.name)}</div><div style="font-size:12px;line-height:1.5;color:${T.muted};">${esc(p.detail)}</div></td>` +
            `<td align="right" valign="middle" style="white-space:nowrap;padding-left:12px;"><div style="font-size:16px;line-height:1.2;color:${T.ink};font-weight:700;${tabular}">${esc(p.value)}</div>${p.valueLabel ? `<div style="font-size:11px;line-height:1.4;color:${T.faint};">${esc(p.valueLabel)}</div>` : ""}</td>` +
            `</tr></table></td></tr>`;
        })
        .join("");
      return row(`<table role="presentation" width="100%" cellspacing="0" cellpadding="0">${rows}</table>`);
    }
    case "kv": {
      const rows = b.rows
        .map((r) => `<tr><td style="padding:7px 0;border-bottom:1px solid ${T.hair};font-size:13px;line-height:1.5;color:${T.muted};width:38%;vertical-align:top;">${esc(r.k)}</td><td style="padding:7px 0 7px 12px;border-bottom:1px solid ${T.hair};font-size:13px;line-height:1.5;color:${T.ink};font-weight:500;vertical-align:top;${tabular}">${parts(r.v)}</td></tr>`)
        .join("");
      return row(`<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-top:10px;">${rows}</table>`);
    }
    case "callout": {
      const tone = b.tone ?? "indigo";
      const bg = tone === "amber" ? T.amberTint : tone === "red" ? T.redTint : T.indigoTint;
      const accent = tone === "amber" ? T.amber : tone === "red" ? T.red : T.indigo;
      const title = b.title ? `<div style="font-size:12px;line-height:1.4;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:${accent};margin-bottom:6px;">${esc(b.title)}</div>` : "";
      return row(
        `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:separate;"><tr><td style="background:${bg};border-left:3px solid ${accent};border-radius:8px;padding:14px 16px;">${title}<div style="font-size:14px;line-height:1.6;color:${T.ink2};">${parts(b.parts)}</div></td></tr></table>`,
        `18px ${T.pad}px 0`,
      );
    }
    case "code": {
      const caption = b.caption ? `<div style="margin-top:8px;font-size:12px;line-height:1.5;color:${T.muted};">${esc(b.caption)}</div>` : "";
      return row(
        `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:separate;"><tr><td style="background:${T.codeBg};border-radius:10px;padding:14px 16px;font-family:${T.mono};font-size:13px;line-height:1.6;color:${T.codeInk};word-break:break-all;">${esc(b.text)}</td></tr></table>${caption}`,
        `16px ${T.pad}px 0`,
      );
    }
    case "list": {
      const items = b.items.map((it) => `<tr><td width="18" valign="top" style="font-size:15px;line-height:1.6;color:${T.indigo};">•</td><td style="font-size:15px;line-height:1.6;color:${T.ink2};padding-bottom:6px;">${parts(it)}</td></tr>`).join("");
      return row(`<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-top:12px;">${items}</table>`);
    }
    case "steps": {
      const items = b.items
        .map((it, i) => `<tr><td width="30" valign="top" style="padding-top:${i === 0 ? 0 : 14}px;"><div style="width:24px;height:24px;border-radius:12px;background:${T.ink};color:#fff;font-size:12px;font-weight:700;line-height:24px;text-align:center;${tabular}">${i + 1}</div></td>` +
          `<td valign="top" style="padding-top:${i === 0 ? 0 : 14}px;padding-left:8px;"><div style="font-size:14px;line-height:1.5;color:${T.ink};font-weight:600;">${esc(it.title)}</div><div style="font-size:14px;line-height:1.6;color:${T.ink2};">${parts(it.parts)}</div></td></tr>`)
        .join("");
      return row(`<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-top:16px;">${items}</table>`);
    }
    case "meter": {
      const tone = b.tone ?? "indigo";
      const color = tone === "amber" ? T.amber : tone === "red" ? T.red : T.indigo;
      const sub = b.sub ? `<div style="margin-top:8px;font-size:12px;line-height:1.5;color:${T.muted};">${esc(b.sub)}</div>` : "";
      return row(
        `<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>` +
          `<td style="font-size:13px;line-height:1.4;color:${T.ink2};font-weight:500;">${esc(b.label)}</td>` +
          `<td align="right" style="font-size:13px;line-height:1.4;color:${T.ink};font-weight:700;${tabular}">${esc(b.value)}</td></tr></table>` +
          `<div style="height:8px;font-size:0;line-height:0;">&nbsp;</div>${bar(b.share, color, 10)}${sub}`,
        `18px ${T.pad}px 0`,
      );
    }
    case "button": {
      const href = safeHref(b.href) ?? siteUrl();
      const secondary = b.secondary && safeHref(b.secondary.href)
        ? `<td valign="middle" style="padding-left:18px;"><a href="${esc(safeHref(b.secondary.href)!)}" style="font-size:14px;line-height:1.4;color:${T.indigo};text-decoration:none;font-weight:600;">${esc(b.secondary.label)} &rarr;</a></td>`
        : "";
      return row(
        `<table role="presentation" cellspacing="0" cellpadding="0" style="border-collapse:separate;"><tr>` +
          `<td bgcolor="${T.indigo}" style="background:${T.indigo};border-radius:8px;"><a href="${esc(href)}" style="display:inline-block;padding:12px 22px;font-size:15px;line-height:1.3;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px;">${esc(b.label)}</a></td>${secondary}</tr></table>`,
        `28px ${T.pad}px 0`,
      );
    }
    case "sessions": {
      const rows = b.rows
        .map((s, i) => `<tr><td style="padding:${i === 0 ? 12 : 8}px 0 0;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>` +
          `<td style="font-size:13px;line-height:1.4;color:${T.ink};font-weight:500;">${esc(s.label)}<div style="font-size:12px;line-height:1.5;color:${T.faint};">${esc(s.meta)}</div></td>` +
          `<td align="right" valign="top" style="font-size:13px;line-height:1.4;color:${T.ink};font-weight:600;white-space:nowrap;padding-left:12px;${tabular}">${esc(s.value)}</td></tr></table></td></tr>`)
        .join("");
      return row(`<table role="presentation" width="100%" cellspacing="0" cellpadding="0">${rows}</table>`);
    }
    case "spacer":
      return `<tr><td style="height:${b.px ?? 8}px;font-size:0;line-height:0;">&nbsp;</td></tr>`;
  }
}

// ---------- text blocks ----------

function textBlock(b: Block): string[] {
  const line = (s: string) => s.replace(/\s+/g, " ").trim();
  switch (b.type) {
    case "p": return ["", line(partsText(b.parts))];
    case "section": return ["", `— ${b.title.toUpperCase()}${b.aside ? ` (${b.aside})` : ""} —`];
    case "stats": return ["", ...b.items.map((i) => `${i.label}: ${i.value}${i.delta ? ` (${i.delta.text})` : ""}`)];
    case "bars": return ["", ...b.rows.map((r) => `${r.label}${r.sub ? ` · ${r.sub}` : ""}: ${r.value} (${pct(r.share)})`)];
    case "habits": {
      const compared = b.rows.some((h) => h.top != null);
      return ["", compared ? `${b.legend.you} · ${b.legend.top}` : b.legend.you, ...b.rows.map((h) => `${h.name}${h.inverse ? " (lower is better)" : ""}: ${h.you == null ? "—" : pct(h.you)}${h.top == null ? "" : ` · ${pct(h.top)}`} — ${h.description}`)];
    }
    case "people": return ["", ...b.rows.map((p) => `${p.name}: ${p.value}${p.valueLabel ? ` ${p.valueLabel}` : ""} — ${p.detail}`)];
    case "kv": return ["", ...b.rows.map((r) => `${r.k}: ${line(partsText(r.v))}`)];
    case "callout": return ["", `${b.title ? `${b.title}: ` : ""}${line(partsText(b.parts))}`];
    case "code": return ["", `    ${b.text}`, ...(b.caption ? [b.caption] : [])];
    case "list": return ["", ...b.items.map((it) => `• ${line(partsText(it))}`)];
    case "steps": return ["", ...b.items.map((it, i) => `${i + 1}. ${it.title} — ${line(partsText(it.parts))}`)];
    case "meter": return ["", `${b.label}: ${b.value} (${pct(b.share)})`, ...(b.sub ? [b.sub] : [])];
    case "button": return ["", `${b.label}: ${safeHref(b.href) ?? siteUrl()}`, ...(b.secondary && safeHref(b.secondary.href) ? [`${b.secondary.label}: ${safeHref(b.secondary.href)}`] : [])];
    case "sessions": return ["", ...b.rows.map((s) => `${s.label} (${s.meta}): ${s.value}`)];
    case "spacer": return [];
  }
}

// ---------- the page ----------

function primaryHref(doc: EmailDoc): string | null {
  const b = doc.blocks.find((x): x is Extract<Block, { type: "button" }> => x.type === "button");
  return b ? safeHref(b.href) : null;
}

export function renderHtml(doc: EmailDoc): string {
  const raw = primaryHref(doc);
  const footerLinks = [
    `<a href="${esc(siteUrl())}" style="color:${T.faint};text-decoration:none;">${esc(new URL(siteUrl()).host)}</a>`,
    ...(doc.footer.preferencesUrl && safeHref(doc.footer.preferencesUrl) ? [`<a href="${esc(doc.footer.preferencesUrl)}" style="color:${T.faint};text-decoration:underline;">Email preferences</a>`] : []),
    ...(doc.footer.unsubscribeUrl && safeHref(doc.footer.unsubscribeUrl) ? [`<a href="${esc(doc.footer.unsubscribeUrl)}" style="color:${T.faint};text-decoration:underline;">${esc(doc.footer.unsubscribeLabel ?? "Unsubscribe")}</a>`] : []),
  ].join(` &nbsp;&middot;&nbsp; `);

  return `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<meta name="x-apple-disable-message-reformatting">
<title>${esc(doc.subject)}</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
  body { margin:0; padding:0; -webkit-text-size-adjust:100%; }
  a { color:${T.indigo}; }
  @media only screen and (max-width: 600px) {
    .mm-card td[style*="padding:0 ${T.pad}px"], .mm-pad { padding-left:22px !important; padding-right:22px !important; }
    .mm-outer { padding:16px 8px !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background:${T.canvas};font-family:${T.font};color:${T.ink};">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:${T.canvas};">${esc(doc.preheader)}${"&#847;&zwnj;&nbsp;".repeat(40)}</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:${T.canvas};">
<tr><td align="center" class="mm-outer" style="padding:40px 16px;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="mm-card" style="max-width:${T.width}px;background:${T.card};border:1px solid ${T.line};border-radius:14px;border-collapse:separate;">
<tr><td style="padding:30px ${T.pad}px 0;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
    <td valign="middle" style="white-space:nowrap;"><a href="${siteUrl()}" style="text-decoration:none;"><img src="${markUrl()}" width="28" height="28" alt="Metermark" style="display:inline-block;vertical-align:middle;border-radius:7px;"><span style="display:inline-block;vertical-align:middle;margin-left:10px;font-size:15px;font-weight:700;letter-spacing:-0.2px;color:${T.ink};">Metermark</span></a></td>
    ${doc.eyebrow ? `<td align="right" valign="middle" style="font-size:12px;line-height:1.4;color:${T.faint};${tabular}">${esc(doc.eyebrow)}</td>` : ""}
  </tr></table>
</td></tr>
<tr><td style="padding:28px ${T.pad}px 0;font-size:24px;line-height:1.25;font-weight:700;letter-spacing:-0.4px;color:${T.ink};">${esc(doc.heading)}</td></tr>
${doc.lead ? `<tr><td style="padding:12px ${T.pad}px 0;font-size:15px;line-height:1.6;color:${T.ink2};">${parts(doc.lead)}</td></tr>` : ""}
${doc.blocks.map(htmlBlock).join("\n")}
<tr><td style="padding:32px ${T.pad}px 30px;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td style="border-top:1px solid ${T.hair};padding-top:18px;font-size:12px;line-height:1.7;color:${T.faint};">
    ${esc(doc.footer.reason)}<br>
    ${footerLinks}${raw ? `<br><span style="color:${T.faint};">If the button does not work, paste this link into your browser:</span><br><span style="word-break:break-all;color:${T.muted};">${esc(raw)}</span>` : ""}
  </td></tr></table>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

export function renderText(doc: EmailDoc): string {
  const out: string[] = [doc.heading, ""];
  if (doc.lead) out.push(partsText(doc.lead).replace(/\s+/g, " ").trim());
  for (const b of doc.blocks) out.push(...textBlock(b));
  out.push("", "—", doc.footer.reason, `Metermark · ${siteUrl()}`);
  if (doc.footer.preferencesUrl) out.push(`Email preferences: ${doc.footer.preferencesUrl}`);
  if (doc.footer.unsubscribeUrl) out.push(`${doc.footer.unsubscribeLabel ?? "Unsubscribe"}: ${doc.footer.unsubscribeUrl}`);
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

/** The doc as a ready-to-send message: HTML, its text twin, reply-to, tags, and unsubscribe headers when the doc carries the URL. */
export function renderEmail(doc: EmailDoc): EmailMessage & { kind: string; category: EmailCategory } {
  const headers: Record<string, string> = {};
  const unsub = doc.footer.unsubscribeUrl ? safeHref(doc.footer.unsubscribeUrl) : null;
  if (unsub) {
    headers["List-Unsubscribe"] = `<${unsub}>`;
    headers["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click";
  }
  return {
    kind: doc.kind,
    category: doc.category,
    to: doc.to,
    subject: doc.subject,
    html: renderHtml(doc),
    text: renderText(doc),
    ...(doc.replyTo ? { replyTo: doc.replyTo } : {}),
    ...(Object.keys(headers).length ? { headers } : {}),
    tags: [{ name: "kind", value: doc.kind.replace(/[^a-zA-Z0-9_-]/g, "_") }],
  };
}
