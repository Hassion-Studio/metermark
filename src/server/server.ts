import { Database } from "bun:sqlite";
import { openDb, getSession, addCorrection, getMeta, listCorrections, saveClassification } from "../db.ts";
import { ingestLogs, ingestMetrics, envSnippet } from "../collectors/claude-otel.ts";
import type { Mapping } from "../collectors/types.ts";
import { COLLECTORS } from "../collectors/index.ts";
import { answer } from "./nlq.ts";
import { classifySession, loadTaxonomy } from "../classify/classifier.ts";
import { pickBackend } from "../classify/backends.ts";
import { teamRows } from "./team.ts";
import { benchmarks, exemplars } from "./benchmarks.ts";
import { latestPlaybook } from "../playbook.ts";
import { listDistilled } from "../distill.ts";
import { loadIdentity } from "../identity.ts";
import { contentTier, contentDbPath, openContentDb, readSessionContent, contentStatus } from "../content.ts";
import { existsSync } from "node:fs";
import { thinkingReport, type ThinkingReport } from "@metermark/core/thinking";

export interface ServerOptions { dbPath: string; port: number; otelPort: number; root: string; mapping: Mapping | null }

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

/** Date range plus the automation scope. `automated=exclude` (default) hides cron/SDK sessions, `only` shows just them, `include` shows all. */
function rangeWhere(url: URL): { where: string; params: string[] } {
  const from = url.searchParams.get("from"), to = url.searchParams.get("to");
  const parts: string[] = []; const params: string[] = [];
  if (from) { parts.push("started_at >= ?"); params.push(from); }
  if (to) { parts.push("started_at < ?"); params.push(to); }
  const auto = url.searchParams.get("automated") ?? "exclude";
  if (auto === "exclude") parts.push("automated = 0"); else if (auto === "only") parts.push("automated = 1");
  return { where: parts.length ? parts.join(" AND ") : "1=1", params };
}

/** The same range with no automation filter, for the totals that must count everything. */
function rangeOnly(url: URL): { where: string; params: string[] } {
  const u = new URL(url); u.searchParams.set("automated", "include"); return rangeWhere(u);
}

/** Delivered thinking over the range: every session's profile merged, split at the range's midpoint for drift. ?model= &effort= narrow it. */
export function thinking(db: Database, url: URL): ThinkingReport {
  const { where, params } = rangeWhere(url);
  const rows = db.query(`SELECT session_id, project, started_at, thinking_json FROM sessions WHERE ${where} ORDER BY started_at`).all(...(params as never[])) as { session_id: string; project: string | null; started_at: string; thinking_json: string | null }[];
  const measured = rows.filter((r) => r.thinking_json);
  const mid = measured.length ? new Date((Date.parse(url.searchParams.get("from") ?? measured[0].started_at) + Date.parse(url.searchParams.get("to") ?? measured[measured.length - 1].started_at)) / 2).toISOString() : null;
  return thinkingReport(rows.map((r) => ({ session_id: r.session_id, project: r.project, started_at: r.started_at, thinking: r.thinking_json ? JSON.parse(r.thinking_json) : null })), { model: url.searchParams.get("model"), effort: url.searchParams.get("effort"), splitAt: mid });
}

export function overview(db: Database, url: URL) {
  const { where, params } = rangeWhere(url);
  const q = <T>(sql: string) => db.query(sql).all(...(params as never[])) as T[];
  const totals = db.query(`SELECT COUNT(*) sessions, COALESCE(SUM(cost_usd),0) cost, COALESCE(SUM(subagent_cost_usd),0) subagent_cost, COALESCE(SUM(active_ms),0) active_ms,
      COALESCE(SUM(output_tokens),0) output_tokens, COALESCE(SUM(input_tokens),0) input_tokens, COALESCE(SUM(cache_read_tokens),0) cache_read_tokens, COALESCE(SUM(cache_write_tokens),0) cache_write_tokens,
      COALESCE(SUM(commits),0) commits, COALESCE(SUM(prs),0) prs, COALESCE(SUM(lines_added),0) lines_added, COALESCE(SUM(lines_removed),0) lines_removed,
      COALESCE(SUM(files_edited),0) files_edited, COALESCE(SUM(human_turns),0) human_turns, COALESCE(SUM(tool_calls),0) tool_calls, COALESCE(SUM(api_requests),0) api_requests,
      MIN(started_at) first_at, MAX(ended_at) last_at, COALESCE(AVG(record_bytes),0) avg_record_bytes,
      SUM(CASE WHEN semantic_coverage='full' THEN 1 ELSE 0 END) cov_full, SUM(CASE WHEN semantic_coverage='metadata' THEN 1 ELSE 0 END) cov_metadata, SUM(CASE WHEN semantic_coverage='none' THEN 1 ELSE 0 END) cov_none,
      COALESCE(SUM(CASE WHEN semantic_coverage='full' THEN cost_usd ELSE 0 END),0) cov_full_cost
    FROM sessions WHERE ${where}`).get(...(params as never[])) as any;

  const daily = q<any>(`SELECT date(started_at) d, COUNT(*) sessions, SUM(cost_usd) cost, SUM(output_tokens) output_tokens FROM sessions WHERE ${where} GROUP BY 1 ORDER BY 1`);
  // per-day per-model cost, from models_json
  const dm = q<any>(`SELECT date(s.started_at) d, j.key model, SUM(json_extract(j.value,'$.cost_usd')) cost FROM sessions s, json_each(s.models_json) j WHERE ${where} GROUP BY 1,2`);
  const byDay = new Map<string, Record<string, number>>();
  for (const r of dm) { const m = byDay.get(r.d) ?? {}; m[r.model] = (m[r.model] ?? 0) + r.cost; byDay.set(r.d, m); }
  for (const d of daily) d.by_model = byDay.get(d.d) ?? {};

  const by_model = q<any>(`SELECT j.key model, SUM(json_extract(j.value,'$.cost_usd')) cost, SUM(json_extract(j.value,'$.output')) output_tokens, SUM(json_extract(j.value,'$.cache_read')) cache_read_tokens, SUM(json_extract(j.value,'$.requests')) requests FROM sessions s, json_each(s.models_json) j WHERE ${where} GROUP BY 1 ORDER BY 2 DESC`);
  const by_intent = q<any>(`SELECT COALESCE(intent,'unlabeled') intent, COUNT(*) sessions, SUM(cost_usd) cost, SUM(active_ms) active_ms, SUM(commits) commits, SUM(lines_added) lines_added FROM sessions WHERE ${where} GROUP BY 1 ORDER BY 3 DESC`);
  const by_project = q<any>(`SELECT COALESCE(project,'(unmapped)') project, COUNT(*) sessions, SUM(cost_usd) cost, SUM(active_ms) active_ms, SUM(commits) commits FROM sessions WHERE ${where} GROUP BY 1 ORDER BY 3 DESC`);
  const work = q<any>(`SELECT COALESCE(work_relatedness,'unlabeled') k, COUNT(*) sessions, SUM(cost_usd) cost FROM sessions WHERE ${where} GROUP BY 1 ORDER BY 3 DESC`);
  const work_basis = q<any>(`SELECT COALESCE(work_relatedness,'unlabeled') k, CASE WHEN work_basis IS NULL THEN 'pending' WHEN work_basis IN ('model','correction') THEN work_basis ELSE substr(work_basis, 1, instr(work_basis, ':') - 1) END basis, COUNT(*) sessions, SUM(cost_usd) cost FROM sessions WHERE ${where} GROUP BY 1, 2 ORDER BY 4 DESC`);
  const tools = q<any>(`SELECT j.key tool, SUM(j.value) calls FROM sessions s, json_each(s.tools_json) j WHERE ${where} GROUP BY 1 ORDER BY 2 DESC LIMIT 12`);
  const topics = q<any>(`SELECT j.value topic, COUNT(*) sessions, SUM(s.cost_usd) cost FROM sessions s, json_each(s.topics_json) j WHERE ${where} GROUP BY 1 ORDER BY 3 DESC LIMIT 30`);
  const by_surface = q<any>(`SELECT surface, auth_mode, COUNT(*) sessions, SUM(cost_usd) cost FROM sessions WHERE ${where} GROUP BY 1,2 ORDER BY 4 DESC`);
  const by_vendor = q<any>(`SELECT vendor, harness, COUNT(*) sessions, SUM(cost_usd) cost, SUM(active_ms) active_ms, SUM(human_turns) human_turns, SUM(output_tokens) output_tokens, SUM(commits) commits, SUM(lines_added) lines_added,
      SUM(CASE WHEN cost_basis='list' THEN cost_usd ELSE 0 END) cost_list, SUM(CASE WHEN cost_basis='partial' THEN cost_usd ELSE 0 END) cost_partial, SUM(CASE WHEN cost_basis='unpriced' THEN 1 ELSE 0 END) unpriced_sessions,
      COUNT(DISTINCT user_email) users, MIN(started_at) first_at, MAX(ended_at) last_at FROM sessions WHERE ${where} GROUP BY 1,2 ORDER BY 4 DESC`);
  // per-day per-vendor cost for the stacked daily chart
  const dv = q<any>(`SELECT date(started_at) d, vendor, SUM(cost_usd) cost FROM sessions WHERE ${where} GROUP BY 1,2`);
  const byDayVendor = new Map<string, Record<string, number>>();
  for (const r of dv) { const m = byDayVendor.get(r.d) ?? {}; m[r.vendor] = (m[r.vendor] ?? 0) + r.cost; byDayVendor.set(r.d, m); }
  for (const d of daily) d.by_vendor = byDayVendor.get(d.d) ?? {};
  const users = q<any>(`SELECT COALESCE(user_email,'unknown') email, COUNT(*) sessions, SUM(cost_usd) cost FROM sessions WHERE ${where} GROUP BY 1 ORDER BY 3 DESC`);
  // practice rubric: mean of each score over sessions that were scorable (≥3 prompts and labeled)
  const practice = db.query(`SELECT COUNT(*) scored,
      AVG(json_extract(practice_json,'$.specified_upfront')) specified_upfront, AVG(json_extract(practice_json,'$.scoped_small')) scoped_small,
      AVG(json_extract(practice_json,'$.used_tests')) used_tests, AVG(json_extract(practice_json,'$.verified_result')) verified_result,
      AVG(json_extract(practice_json,'$.iterated_blind')) iterated_blind
    FROM sessions WHERE ${where} AND practice_json IS NOT NULL`).get(...(params as never[])) as any;
  // automated sessions in range, whatever the scope — so the page can say what it left out
  const ro = rangeOnly(url);
  const automation = db.query(`SELECT COUNT(*) sessions, COALESCE(SUM(cost_usd),0) cost FROM sessions WHERE ${ro.where} AND automated = 1`).get(...(ro.params as never[])) as any;
  automation.bases = db.query(`SELECT substr(automation_basis, 1, instr(automation_basis, ':') - 1) basis, COALESCE(project, repo, '(unknown)') project, COUNT(*) sessions, SUM(cost_usd) cost FROM sessions WHERE ${ro.where} AND automated = 1 GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 8`).all(...(ro.params as never[]));
  automation.scope = url.searchParams.get("automated") ?? "exclude";
  return { totals, daily, by_model, by_intent, by_project, work, work_basis, practice, tools, topics, by_surface, by_vendor, users, automation, last_import: getMeta(db, "last_import"), generated_at: new Date().toISOString() };
}

export function startServer(o: ServerOptions) {
  const db = openDb(o.dbPath);
  const ro = new Database(o.dbPath, { readonly: true });
  const tax = loadTaxonomy(o.root);
  const otelStats = { events: 0, metrics: 0, sessions: new Set<string>(), last_at: null as string | null, classified: 0 };

  // live prompt classification: text arrives in memory, labels are stored, text is dropped
  const pending = new Map<string, { prompts: string[]; timer: ReturnType<typeof setTimeout> | null }>();
  const onPrompt = (sessionId: string, prompt: string) => {
    const p = pending.get(sessionId) ?? { prompts: [], timer: null };
    p.prompts.push(prompt);
    if (p.timer) clearTimeout(p.timer);
    p.timer = setTimeout(async () => {
      pending.delete(sessionId);
      const rec = getSession(db, sessionId);
      if (!rec) return;
      try {
        const c = await classifySession(rec, p.prompts, tax, { backend: pickBackend() });
        saveClassification(db, sessionId, c); otelStats.classified += 1;
      } catch (e) { console.error("live classify failed:", (e as Error).message); }
    }, 20_000); // debounce: classify once the session has been quiet for 20s
    pending.set(sessionId, p);
  };

  const app = Bun.serve({
    port: o.port,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      try {
        // Headless: this process is the capturing back end and its JSON API. The dashboard UI components
        // live in site/ on demo data; wiring them to this API is future work, so nothing here renders HTML.
        if (path === "/" || path === "/index.html") return json({
          name: "metermark",
          note: "JSON API only. The dashboard UI lives in site/ (demo data); wiring it to this API is future work.",
          endpoints: ["/api/overview", "/api/thinking", "/api/sessions", "/api/session/:id", "/api/session/:id/trace", "/api/query (POST)", "/api/correct (POST)", "/api/corrections", "/api/coverage", "/api/taxonomy", "/api/team", "/api/benchmarks", "/api/exemplars", "/api/playbook", "/api/distilled", "/api/content/status", "/api/otel/status"],
          otlp: `http://localhost:${o.otelPort}`,
        });
        if (path === "/api/overview") return json(overview(db, url));
        if (path === "/api/thinking") return json(thinking(db, url));
        if (path === "/api/sessions") {
          const { where, params } = rangeWhere(url);
          const extra: string[] = []; const p2 = [...params];
          for (const k of ["intent", "project", "work_relatedness", "primary_model", "vendor", "harness", "source", "user_email"]) { const v = url.searchParams.get(k); if (v) { extra.push(`${k} = ?`); p2.push(v); } }
          const limit = Math.min(500, Number(url.searchParams.get("limit") ?? 200));
          const rows = db.query(`SELECT session_id, source, vendor, harness, cost_basis, started_at, ended_at, duration_s, active_ms, human_turns, assistant_turns, primary_model, cost_usd, subagent_cost_usd, output_tokens, cache_read_tokens,
              tool_calls, subagent_count, automated, automation_basis, project, repo, git_branch, git_remote, intent, intents_json, topics_json, work_relatedness, work_confidence, work_basis, label, classifier_confidence, semantic_coverage, commits, pushes, prs, files_edited, lines_added, lines_removed, record_bytes
            FROM sessions WHERE ${where}${extra.length ? " AND " + extra.join(" AND ") : ""} ORDER BY started_at DESC LIMIT ${limit}`).all(...(p2 as never[]));
          return json(rows);
        }
        if (path.startsWith("/api/session/") && path.endsWith("/trace")) {
          // the audit trace, from the content store only — the labels db has nothing to say here
          const id = path.slice("/api/session/".length, -"/trace".length);
          if (!existsSync(contentDbPath())) return json({ tier: contentTier(), stored: false, turns: [] });
          const c = readSessionContent(openContentDb(), id);
          return json(c ? { tier: c.tier, stored: true, stored_at: c.stored_at, truncated: c.truncated, turns: c.turns } : { tier: contentTier(), stored: false, turns: [] });
        }
        if (path === "/api/content/status") return json(existsSync(contentDbPath()) ? contentStatus(openContentDb()) : { tier: contentTier(), sessions: 0, bytes: 0, blobs: 0, blob_bytes: 0, path: contentDbPath() });
        if (path.startsWith("/api/session/")) {
          const rec = getSession(db, path.slice("/api/session/".length));
          return rec ? json(rec) : json({ error: "not found" }, 404);
        }
        if (path === "/api/query" && req.method === "POST") {
          const body = (await req.json()) as { question?: string };
          if (!body.question?.trim()) return json({ error: "question required" }, 400);
          try { return json(await answer(body.question, ro)); } catch (e) { return json({ error: (e as Error).message }, 400); }
        }
        if (path === "/api/correct" && req.method === "POST") {
          const b = (await req.json()) as { session_id: string; field: "intent" | "work_relatedness"; value: string; note?: string };
          const rec = getSession(db, b.session_id);
          if (!rec) return json({ error: "not found" }, 404);
          if (b.field !== "intent" && b.field !== "work_relatedness") return json({ error: "bad field" }, 400);
          addCorrection(db, b.session_id, b.field, (rec as any)[b.field] ?? null, b.value, b.note ?? null);
          if (b.field === "work_relatedness") db.query("UPDATE sessions SET work_relatedness = ?, work_confidence = 1, work_basis = 'correction' WHERE session_id = ?").run(b.value, b.session_id);
          else db.query(`UPDATE sessions SET ${b.field} = ? WHERE session_id = ?`).run(b.value, b.session_id);
          return json({ ok: true, corrections: listCorrections(db).length });
        }
        if (path === "/api/corrections") return json(listCorrections(db));
        if (path === "/api/coverage") {
          const rows = COLLECTORS.map((c) => {
            const d = c.discover();
            const st = db.query("SELECT COUNT(*) n, COALESCE(SUM(cost_usd),0) cost, SUM(CASE WHEN classified_at IS NOT NULL THEN 1 ELSE 0 END) labeled, MIN(started_at) first_at, MAX(ended_at) last_at, COUNT(DISTINCT user_email) users FROM sessions WHERE source = ?").get(c.id) as any;
            return { id: c.id, label: c.label, vendor: c.vendor, harness: c.harness, tap: c.tap, ...d, identities: d.identities.map((i) => ({ email: i.email, plan: i.plan ?? null, auth_mode: i.authMode })), in_store: st.n, cost: st.cost, labeled: st.labeled, first_at: st.first_at, last_at: st.last_at, users: st.users };
          });
          const otelSt = { id: "claude-code-otel", label: "Claude Code · OpenTelemetry", vendor: "anthropic", harness: "claude-code", tap: `OTLP receiver at http://localhost:${o.otelPort}`, present: true, depth: "content", sessions_on_disk: otelStats.sessions.size,
            note: "Forward-only; events carry user.email so accounts resolve per session. Content only with OTEL_LOG_USER_PROMPTS=1, and even then labels are all that is kept. Works identically on Bedrock/Vertex.",
            events: otelStats.events, live_classified: otelStats.classified, last_at: otelStats.last_at, in_store: (db.query("SELECT COUNT(*) n FROM sessions WHERE source='claude-code-otel'").get() as any).n };
          rows.splice(1, 0, otelSt as any);
          return json(rows);
        }
        if (path === "/api/distilled") return json(listDistilled());
        if (path === "/api/playbook") return json(latestPlaybook() ?? { markdown: null, generated_at: null, history: [] });
        if (path === "/api/exemplars") {
          const cdb = existsSync(contentDbPath()) ? openContentDb() : null;
          const has = cdb ? cdb.query("SELECT 1 FROM session_content WHERE session_id = ?") : null;
          return json(exemplars(db, { from: url.searchParams.get("from"), to: url.searchParams.get("to"), limit: Number(url.searchParams.get("limit") ?? 3), hasTrace: (id) => !!has?.get(id) }));
        }
        if (path === "/api/benchmarks") return json(benchmarks(db, { from: url.searchParams.get("from"), to: url.searchParams.get("to"), email: url.searchParams.get("email") }));
        if (path === "/api/team") return json(teamRows(db, { from: url.searchParams.get("from"), to: url.searchParams.get("to"), idcfg: loadIdentity(o.root) }));
        if (path === "/api/taxonomy") return json(tax);
        if (path === "/api/otel/status") return json({ port: o.otelPort, endpoint: `http://localhost:${o.otelPort}`, events: otelStats.events, metrics: otelStats.metrics, sessions: otelStats.sessions.size, last_at: otelStats.last_at, live_classified: otelStats.classified, env: envSnippet(`http://localhost:${o.otelPort}`, false) });
        return new Response("not found", { status: 404 });
      } catch (e) {
        console.error(e);
        return json({ error: (e as Error).message }, 500);
      }
    },
  });

  const otel = Bun.serve({
    port: o.otelPort,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (req.method !== "POST") return new Response("metermark OTLP receiver", { status: 200 });
      let body: any = {};
      try { body = await req.json(); } catch { return json({ error: "expected OTLP JSON (set OTEL_EXPORTER_OTLP_PROTOCOL=http/json)" }, 415); }
      let s;
      if (path === "/v1/logs") s = ingestLogs(body, { db, mapping: o.mapping, onPrompt });
      else if (path === "/v1/metrics") s = ingestMetrics(body, { db, mapping: o.mapping });
      else if (path === "/v1/traces") return json({ partialSuccess: {} });
      else return new Response("not found", { status: 404 });
      otelStats.events += s.events; otelStats.metrics += s.metrics; for (const id of s.sessions) otelStats.sessions.add(id); otelStats.last_at = new Date().toISOString();
      return json({ partialSuccess: {} });
    },
  });

  console.log(`metermark API        → http://localhost:${app.port}  (JSON only; the dashboard UI lives in site/, not wired to this yet)`);
  console.log(`OTLP receiver     → http://localhost:${otel.port}  (run \`metermark env\` for the Claude Code snippet)`);
  return { app, otel };
}
