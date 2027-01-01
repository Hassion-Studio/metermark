/**
 * Call an API route (`site/app/api/v1/<name>/route.ts`) the way the platform would, without a
 * server: import the module and invoke its exported handler with a NextRequest. When
 * `API_BASE_URL` is set the same calls go over HTTP to a running server instead (black-box mode;
 * `bun run dev` locally, or a preview URL), so one test file serves both.
 *
 * Routes that have not been merged yet do not exist here — `hasRoute()` lets a test skip cleanly.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { NextRequest } from "next/server";

export const API_DIR = resolve(import.meta.dir, "../../app/api/v1");
export const API_BASE_URL = process.env.API_BASE_URL?.replace(/\/$/, "") ?? null;
export const BLACK_BOX = API_BASE_URL !== null;

export function routeFile(name: string): string {
  return resolve(API_DIR, name, "route.ts");
}

/** In black-box mode every route is assumed to exist on the server; locally, the file must. */
export function hasRoute(name: string): boolean {
  return BLACK_BOX || existsSync(routeFile(name));
}

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface CallOptions {
  method?: Method;
  /** Bearer token: an API key (`mm_…`) or a JWT. */
  key?: string;
  /** Objects are JSON-encoded; strings are sent verbatim (for malformed/oversized bodies). */
  body?: unknown;
  headers?: Record<string, string>;
  /** Query string, with or without the leading `?`. */
  search?: string;
}

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response> | Response;
const modules = new Map<string, Promise<Record<string, unknown>>>();

function loadRoute(name: string): Promise<Record<string, unknown>> {
  let p = modules.get(name);
  if (!p) {
    p = import(routeFile(name));
    modules.set(name, p);
  }
  return p;
}

function buildInit(opts: CallOptions): { method: Method; headers: Record<string, string>; body: string | undefined } {
  const method = opts.method ?? (opts.body === undefined ? "GET" : "POST");
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.key) headers.authorization = `Bearer ${opts.key}`;
  let body: string | undefined;
  if (opts.body !== undefined) {
    body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
    headers["content-type"] ??= "application/json";
    headers["content-length"] ??= String(Buffer.byteLength(body));
  }
  return { method, headers, body };
}

/** Invoke `/api/v1/<name>`. Throws when the route (or its method) is missing — check `hasRoute` first. */
export async function callRoute(name: string, opts: CallOptions = {}): Promise<Response> {
  const { method, headers, body } = buildInit(opts);
  const search = opts.search ? (opts.search.startsWith("?") ? opts.search : `?${opts.search}`) : "";
  const path = `/api/v1/${name}${search}`;

  if (BLACK_BOX) return fetch(`${API_BASE_URL}${path}`, { method, headers, body });

  const mod = await loadRoute(name);
  const handler = mod[method] as Handler | undefined;
  if (typeof handler !== "function") throw new Error(`${routeFile(name)} does not export ${method}`);
  const req = new NextRequest(`http://localhost:3000${path}`, { method, headers, body });
  return handler(req, { params: Promise.resolve({}) });
}

export interface Reply<T = unknown> { status: number; text: string; json: T | null }

/** Read a Response once: status, raw text, and JSON when it parses. */
export async function reply<T = unknown>(res: Response): Promise<Reply<T>> {
  const text = await res.text();
  let json: T | null = null;
  try { json = JSON.parse(text) as T; } catch { /* not JSON */ }
  return { status: res.status, text, json };
}
