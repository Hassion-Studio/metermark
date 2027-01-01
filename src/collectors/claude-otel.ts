/**
 * Collector: Claude Code OpenTelemetry (OTLP/HTTP, JSON encoding).
 *
 * Claude Code can push metrics + events to any OTLP endpoint. This receiver
 * accepts them on /v1/logs and /v1/metrics, keeps metadata only (tokens, cost,
 * model, tool names, timings), and — when OTEL_LOG_USER_PROMPTS=1 is on — runs
 * the prompt through the edge classifier in memory and stores only the labels.
 * Traces are accepted and dropped.
 *
 * Schema reference: code.claude.com/docs/en/monitoring-usage (verified 2026-09-02).
 */
import type { Database } from "bun:sqlite";
import { costUSD, canonicalModel } from "../pricing.ts";
import { emptyRecord, type SessionRecord, type ModelUsage } from "../schema.ts";
import { getSession, upsertSession } from "../db.ts";
import { applyMapping, normalizeCwd, type Mapping } from "./claude-local.ts";
import { basename } from "node:path";

type Attr = { key: string; value: any };

function attrVal(v: any): unknown {
  if (v == null) return null;
  if ("stringValue" in v) return v.stringValue;
  if ("intValue" in v) return Number(v.intValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("boolValue" in v) return v.boolValue;
  if ("arrayValue" in v) return (v.arrayValue?.values ?? []).map(attrVal);
  return null;
}

function attrs(list: Attr[] | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const a of list ?? []) out[a.key] = attrVal(a.value);
  return out;
}

function nanoToIso(n: string | number | undefined): string {
  if (!n) return new Date().toISOString();
  return new Date(Number(BigInt(String(n)) / 1_000_000n)).toISOString();
}

export interface OtelIngestStats { events: number; metrics: number; sessions: Set<string> }

export interface OtelOptions {
  db: Database;
  mapping: Mapping | null;
  /** Called with the prompt text (in memory) so labels can be computed and the text dropped. */
  onPrompt?: (sessionId: string, prompt: string, meta: Record<string, unknown>) => void;
}

const EVENT_PREFIX = "claude_code.";

export function ingestLogs(body: any, o: OtelOptions): OtelIngestStats {
  const stats: OtelIngestStats = { events: 0, metrics: 0, sessions: new Set() };
  const ins = o.db.query(`INSERT INTO otel_events (session_id, ts, kind, model, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_usd,
      tool_name, success, duration_ms, prompt_length, query_source, user_email, org_id, app_version, cwd, attrs_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const tx = o.db.transaction((records: { res: Record<string, unknown>; rec: any }[]) => {
    for (const { res, rec } of records) {
      const a = { ...res, ...attrs(rec.attributes) };
      const name = String(a["event.name"] ?? rec.body?.stringValue ?? "").replace(EVENT_PREFIX, "");
      const sessionId = String(a["session.id"] ?? "");
      if (!sessionId || !name) continue;
      const ts = a["event.timestamp"] ? String(a["event.timestamp"]) : nanoToIso(rec.timeUnixNano);
      const model = a.model ? String(a.model) : null;
      let input = 0, output = 0, cw = 0, cr = 0, cost = 0;
      if (name === "api_request") {
        input = Number(a.input_tokens ?? 0); output = Number(a.output_tokens ?? 0);
        cw = Number(a.cache_creation_tokens ?? 0); cr = Number(a.cache_read_tokens ?? 0);
        cost = a.cost_usd != null ? Number(a.cost_usd) : costUSD(model, { input, output, cache_write_5m: cw, cache_write_1h: 0, cache_read: cr }, a.speed as string);
      }
      if (name === "user_prompt" && typeof a.prompt === "string" && a.prompt && o.onPrompt) {
        o.onPrompt(sessionId, a.prompt, { cwd: a["workspace.host_paths"], ts });
      }
      // never persist content fields
      const safe: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(a)) if (!["prompt", "response", "tool_input", "tool_parameters", "body", "error"].includes(k)) safe[k] = v;
      ins.run(sessionId, ts, name, model, input, output, cw, cr, cost,
        (a.tool_name as string) ?? null, a.success == null ? null : (String(a.success) === "true" ? 1 : 0),
        a.duration_ms == null ? null : Number(a.duration_ms), a.prompt_length == null ? null : Number(a.prompt_length),
        (a.query_source as string) ?? null, (a["user.email"] as string) ?? null, (a["organization.id"] as string) ?? null,
        (a["app.version"] as string) ?? null, Array.isArray(a["workspace.host_paths"]) ? String((a["workspace.host_paths"] as unknown[])[0] ?? "") : null,
        JSON.stringify(safe).slice(0, 2000));
      stats.events += 1; stats.sessions.add(sessionId);
    }
  });
  const flat: { res: Record<string, unknown>; rec: any }[] = [];
  for (const rl of body?.resourceLogs ?? []) {
    const res = attrs(rl.resource?.attributes);
    for (const sl of rl.scopeLogs ?? []) for (const rec of sl.logRecords ?? []) flat.push({ res, rec });
  }
  tx(flat);
  for (const id of stats.sessions) rollupSession(id, o);
  return stats;
}

export function ingestMetrics(body: any, o: OtelOptions): OtelIngestStats {
  const stats: OtelIngestStats = { events: 0, metrics: 0, sessions: new Set() };
  const ins = o.db.query(`INSERT INTO otel_events (session_id, ts, kind, model, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_usd, duration_ms, attrs_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  const tx = o.db.transaction((points: { res: Record<string, unknown>; name: string; dp: any }[]) => {
    for (const { res, name, dp } of points) {
      const a = { ...res, ...attrs(dp.attributes) };
      const sessionId = String(a["session.id"] ?? "");
      if (!sessionId) continue;
      const v = dp.asDouble != null ? Number(dp.asDouble) : Number(dp.asInt ?? 0);
      const ts = nanoToIso(dp.timeUnixNano);
      const short = name.replace(EVENT_PREFIX, "");
      // Only the metrics that are not derivable from api_request events are stored as their own rows.
      if (short === "lines_of_code.count" || short === "commit.count" || short === "pull_request.count" || short === "active_time.total" || short === "session.count") {
        ins.run(sessionId, ts, "metric:" + short, null, 0, 0, 0, 0, 0, short === "active_time.total" ? Math.round(v * 1000) : Math.round(v),
          JSON.stringify({ type: a.type ?? null, model: a.model ?? null, value: v }));
        stats.metrics += 1; stats.sessions.add(sessionId);
      }
    }
  });
  const flat: { res: Record<string, unknown>; name: string; dp: any }[] = [];
  for (const rm of body?.resourceMetrics ?? []) {
    const res = attrs(rm.resource?.attributes);
    for (const sm of rm.scopeMetrics ?? []) for (const m of sm.metrics ?? []) {
      const dps = m.sum?.dataPoints ?? m.gauge?.dataPoints ?? m.histogram?.dataPoints ?? [];
      for (const dp of dps) flat.push({ res, name: m.name, dp });
    }
  }
  tx(flat);
  for (const id of stats.sessions) rollupSession(id, o);
  return stats;
}

/** Fold the otel_events rows for one session into a SessionRecord. Local-history import wins if present. */
export function rollupSession(sessionId: string, o: OtelOptions) {
  const existing = getSession(o.db, sessionId);
  if (existing && existing.source === "claude-code-local") return; // richer source already imported
  const rows = o.db.query("SELECT * FROM otel_events WHERE session_id = ? ORDER BY ts").all(sessionId) as any[];
  if (!rows.length) return;
  const r: SessionRecord = existing ?? emptyRecord(sessionId, "claude-code-otel");
  // reset aggregates; labels (if classified live) are preserved
  Object.assign(r, { models: {}, input_tokens: 0, output_tokens: 0, cache_write_tokens: 0, cache_read_tokens: 0, cost_usd: 0, api_requests: 0, tool_calls: 0, tools: {}, human_turns: 0, assistant_turns: 0, active_ms: 0, commits: 0, prs: 0, lines_added: 0, lines_removed: 0, subagent_cost_usd: 0, subagent_count: 0 });
  const seenAgents = new Set<string>();
  r.started_at = rows[0].ts; r.ended_at = rows[rows.length - 1].ts;
  for (const e of rows) {
    if (e.user_email) r.user_email = e.user_email;
    if (e.org_id) r.org_id = e.org_id;
    if (e.app_version) r.app_version = e.app_version;
    if (e.cwd && !r.cwd) r.cwd = e.cwd;
    switch (e.kind) {
      case "api_request": {
        const key = canonicalModel(e.model) ?? "unknown";
        const mu: ModelUsage = r.models[key] ?? { requests: 0, input: 0, output: 0, cache_write_5m: 0, cache_write_1h: 0, cache_read: 0, cost_usd: 0 };
        mu.requests += 1; mu.input += e.input_tokens; mu.output += e.output_tokens; mu.cache_write_5m += e.cache_write_tokens; mu.cache_read += e.cache_read_tokens; mu.cost_usd += e.cost_usd;
        r.models[key] = mu;
        r.assistant_turns += 1;
        if (e.query_source && e.query_source !== "repl_main_thread" && e.query_source !== "main") { r.subagent_cost_usd += e.cost_usd; seenAgents.add(e.query_source); }
        break;
      }
      case "user_prompt": r.human_turns += 1; break;
      case "tool_result": r.tool_calls += 1; if (e.tool_name) r.tools[e.tool_name] = (r.tools[e.tool_name] ?? 0) + 1; break;
      case "metric:lines_of_code.count": { const t = JSON.parse(e.attrs_json).type; if (t === "added") r.lines_added += e.duration_ms; else if (t === "removed") r.lines_removed += e.duration_ms; break; }
      case "metric:commit.count": r.commits += e.duration_ms; break;
      case "metric:pull_request.count": r.prs += e.duration_ms; break;
      case "metric:active_time.total": r.active_ms += e.duration_ms; break;
    }
  }
  r.subagent_count = seenAgents.size;
  for (const m of Object.values(r.models)) {
    r.input_tokens += m.input; r.output_tokens += m.output; r.cache_write_tokens += m.cache_write_5m + m.cache_write_1h; r.cache_read_tokens += m.cache_read; r.cost_usd += m.cost_usd; r.api_requests += m.requests;
  }
  r.primary_model = Object.entries(r.models).sort((a, b) => b[1].cost_usd - a[1].cost_usd)[0]?.[0] ?? null;
  r.duration_s = Math.max(0, Math.round((Date.parse(r.ended_at) - Date.parse(r.started_at)) / 1000));
  const norm = normalizeCwd(r.cwd);
  r.repo = norm ? basename(norm) : r.repo;
  const mapped = applyMapping(norm, o.mapping);
  r.project = mapped.project ?? r.repo; r.team = mapped.team ?? r.team;
  if (!r.classified_at) r.semantic_coverage = r.human_turns ? "metadata" : "none";
  r.imported_at = new Date().toISOString();
  upsertSession(o.db, r, { preserveLabels: true });
}

/** Env snippet a developer pastes to point Claude Code at this receiver. */
export function envSnippet(endpoint: string, withPrompts: boolean): string {
  return [
    "export CLAUDE_CODE_ENABLE_TELEMETRY=1",
    "export OTEL_METRICS_EXPORTER=otlp",
    "export OTEL_LOGS_EXPORTER=otlp",
    "export OTEL_EXPORTER_OTLP_PROTOCOL=http/json",
    `export OTEL_EXPORTER_OTLP_ENDPOINT=${endpoint}`,
    "export OTEL_METRIC_EXPORT_INTERVAL=10000",
    "export OTEL_LOGS_EXPORT_INTERVAL=5000",
    withPrompts ? "export OTEL_LOG_USER_PROMPTS=1   # prompt text is classified in memory by the receiver and never stored" : "# export OTEL_LOG_USER_PROMPTS=1   # opt in: enables live intent classification (labels only are kept)",
  ].join("\n");
}
