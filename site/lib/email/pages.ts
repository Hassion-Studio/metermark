/**
 * The two small pages an email links to: /email/preferences and /email/unsubscribe. Plain HTML in
 * the email's own look, no React, no session — the signed link is the credential.
 */
import { CATEGORY_COPY, OPTIONAL_CATEGORIES, type EmailPreferences, type OptionalCategory } from "./prefs";
import { esc, markUrl, siteUrl, T } from "./layout";

function shell(title: string, body: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
  body{margin:0;background:${T.canvas};font-family:${T.font};color:${T.ink};-webkit-font-smoothing:antialiased}
  .wrap{max-width:520px;margin:48px auto;padding:0 16px}
  .card{background:#fff;border:1px solid ${T.line};border-radius:14px;padding:32px 36px}
  .brand{display:flex;align-items:center;gap:10px;font-weight:700;font-size:15px;text-decoration:none;color:${T.ink}}
  .brand img{width:28px;height:28px;border-radius:7px}
  h1{font-size:22px;letter-spacing:-.3px;margin:24px 0 8px}
  p{font-size:15px;line-height:1.6;color:${T.ink2};margin:0 0 12px}
  .row{display:flex;gap:14px;align-items:flex-start;padding:14px 0;border-top:1px solid ${T.hair}}
  .row:last-of-type{border-bottom:1px solid ${T.hair}}
  .row input{margin-top:4px;width:18px;height:18px;accent-color:${T.indigo}}
  .row b{display:block;font-size:14px}
  .row span{display:block;font-size:13px;color:${T.muted};line-height:1.5}
  .btn{display:inline-block;margin-top:20px;background:${T.indigo};color:#fff;border:0;border-radius:8px;padding:11px 20px;font:600 15px ${T.font};cursor:pointer}
  .muted{font-size:13px;color:${T.faint};margin-top:18px}
  .ok{background:${T.indigoTint};border-left:3px solid ${T.indigo};border-radius:8px;padding:12px 16px;font-size:14px;color:${T.ink2};margin:16px 0}
  a{color:${T.indigo}}
</style></head><body><div class="wrap"><div class="card"><a class="brand" href="${esc(siteUrl())}"><img src="${esc(markUrl())}" alt="">Metermark</a>${body}</div></div></body></html>`;
}

export function preferencesPage(input: { prefs: EmailPreferences; action: string; saved?: boolean; email?: string | null }): string {
  const rows = OPTIONAL_CATEGORIES.map((c) => `<label class="row"><input type="checkbox" name="${c}" ${input.prefs[c] ? "checked" : ""}><div><b>${esc(CATEGORY_COPY[c].name)}</b><span>${esc(CATEGORY_COPY[c].description)}</span></div></label>`).join("");
  return shell("Email preferences", `
<h1>Email preferences</h1>
<p>${input.email ? `For <b>${esc(input.email)}</b>. ` : ""}Invitations and account notices always arrive; these two are yours to switch.</p>
${input.saved ? `<div class="ok">Saved.</div>` : ""}
<form method="post" action="${esc(input.action)}">${rows}<button class="btn" type="submit">Save</button></form>
<p class="muted">This link is tied to your account; anyone holding it can change these two switches and nothing else.</p>`);
}

export function unsubscribePage(input: { category: OptionalCategory; done: boolean; action: string; preferencesUrl: string }): string {
  const name = CATEGORY_COPY[input.category].name.toLowerCase();
  return shell(input.done ? "Unsubscribed" : "Unsubscribe", input.done
    ? `<h1>Done.</h1><p>You will not get the ${esc(name)} any more. Changed your mind, or want to stop the other kind too? <a href="${esc(input.preferencesUrl)}">Email preferences</a>.</p>`
    : `<h1>Stop the ${esc(name)}?</h1><p>${esc(CATEGORY_COPY[input.category].description)}</p><form method="post" action="${esc(input.action)}"><button class="btn" type="submit">Unsubscribe</button></form><p class="muted">Or adjust both switches on <a href="${esc(input.preferencesUrl)}">email preferences</a>.</p>`);
}

export function invalidLinkPage(): string {
  return shell("Link not valid", `<h1>This link is not valid.</h1><p>It may have been cut short by a mail client. Open the email again and use the link at the bottom.</p>`);
}
