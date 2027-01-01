import { ModelError } from "./types";

function stripFences(s: string): string {
  const t = s.trim();
  const m = t.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  return m ? m[1] : t;
}

/**
 * Parse a model reply as JSON, tolerating code fences and leading/trailing prose. On failure it
 * throws a `ModelError("parse")` — the reply text is deliberately not included in the error.
 */
export function parseModelJson(text: string, backend: string): unknown {
  const t = stripFences(text);
  try { return JSON.parse(t); } catch { /* fall through */ }
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a >= 0 && b > a) {
    try { return JSON.parse(t.slice(a, b + 1)); } catch { /* fall through */ }
  }
  throw new ModelError(backend, "parse");
}

export function asCount(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0;
}
