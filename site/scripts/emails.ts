/**
 * Render or send every email in the catalog with its sample data.
 *
 *   bun run emails preview                 writes .emails/index.html and one file per kind
 *   bun run emails preview --out <dir>     somewhere else
 *   bun run emails send --to you@x.io      sends every kind to one address (needs RESEND_API_KEY)
 *   bun run emails send --to you@x.io --kind recap.org,quota.exceeded
 *   bun run emails list                    the catalog as a table
 *
 * Sends go straight through lib/email/resend.ts — no send log, no preferences — and carry a
 * "[Preview]" subject prefix so nobody mistakes one for the real thing.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { CATALOG } from "@/lib/email/catalog";
import { renderEmail } from "@/lib/email/layout";
import { PREVIEW_SEND_SPACING_MS, sleep } from "@/lib/email/preview";
import { emailConfigured, sendEmail } from "@/lib/email/resend";

const args = process.argv.slice(2);
const cmd = args[0] ?? "preview";
const flag = (name: string): string | null => {
  const i = args.indexOf(name);
  return i >= 0 ? (args[i + 1] ?? null) : null;
};

function galleryHtml(): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);
  const rows = CATALOG.map((e) => {
    const doc = e.sample();
    return `<li><a href="./${e.kind}.html" target="frame" data-kind="${esc(e.kind)}"><b>${esc(e.name)}</b><span>${esc(e.category)} · to ${esc(e.to)}</span><em>${esc(doc.subject)}</em></a></li>`;
  }).join("\n");
  return `<!doctype html><html><head><meta charset="utf-8"><title>Metermark emails</title>
<style>
  body{margin:0;font:14px/1.5 Inter,-apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#070607;background:#f5f5f7;display:grid;grid-template-columns:340px 1fr;height:100vh}
  aside{overflow:auto;border-right:1px solid #e6e6ea;background:#fff}
  h1{font-size:15px;margin:0;padding:18px 20px 10px;letter-spacing:-.2px}
  p.note{margin:0;padding:0 20px 14px;color:#6e6e73;font-size:12px}
  ul{list-style:none;margin:0;padding:0 0 30px}
  li a{display:block;padding:10px 20px;border-top:1px solid #f0f0f2;text-decoration:none;color:inherit}
  li a:hover,li a.on{background:#eef0ff}
  li a b{display:block;font-weight:600}
  li a span{display:block;color:#8e8e93;font-size:12px}
  li a em{display:block;color:#3c3c43;font-size:12px;font-style:normal;margin-top:2px}
  iframe{border:0;width:100%;height:100%;background:#f5f5f7}
</style></head><body>
<aside><h1>Metermark emails · ${CATALOG.length}</h1><p class="note">Sample data. Click an email to view it; every one has a plain-text twin.</p><ul>${rows}</ul></aside>
<iframe name="frame" src="./${CATALOG[0].kind}.html"></iframe>
<script>document.querySelectorAll('li a').forEach(a=>a.addEventListener('click',()=>{document.querySelectorAll('li a').forEach(x=>x.classList.remove('on'));a.classList.add('on')}))</script>
</body></html>`;
}

if (cmd === "list") {
  if (args.includes("--md")) {
    console.log("| kind | category | to | fires on | once |\n|---|---|---|---|---|");
    for (const e of CATALOG) console.log(`| \`${e.kind}\` | ${e.category} | ${e.to} | ${e.trigger} | ${e.once} |`);
  } else {
    for (const e of CATALOG) console.log(`${e.kind.padEnd(28)} ${e.category.padEnd(14)} ${e.to}`);
  }
} else if (cmd === "preview") {
  const out = resolve(flag("--out") ?? ".emails");
  mkdirSync(out, { recursive: true });
  for (const e of CATALOG) {
    const msg = renderEmail(e.sample());
    writeFileSync(resolve(out, `${e.kind}.html`), msg.html!);
    writeFileSync(resolve(out, `${e.kind}.txt`), msg.text);
  }
  writeFileSync(resolve(out, "index.html"), galleryHtml());
  console.log(`${CATALOG.length} emails rendered to ${out}/index.html`);
} else if (cmd === "send") {
  const to = flag("--to");
  if (!to) { console.error("--to is required"); process.exit(2); }
  if (!emailConfigured()) { console.error("RESEND_API_KEY is not set"); process.exit(2); }
  const only = flag("--kind")?.split(",").map((s) => s.trim()).filter(Boolean);
  const entries = only ? CATALOG.filter((e) => only.includes(e.kind)) : CATALOG;
  if (!entries.length) { console.error("no matching kinds"); process.exit(2); }
  for (const [i, e] of entries.entries()) {
    if (i > 0) await sleep(PREVIEW_SEND_SPACING_MS);
    const msg = renderEmail(e.sample());
    const id = await sendEmail({ ...msg, to, subject: `[Preview] ${msg.subject}` });
    console.log(`sent ${e.kind.padEnd(28)} → ${to}  ${id}`);
  }
} else {
  console.error(`unknown command: ${cmd}`);
  process.exit(2);
}
