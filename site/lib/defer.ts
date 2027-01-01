/**
 * Run work after the response is sent. Inside a Next request scope this is `after()` (keeps the
 * Fluid instance alive until it finishes); outside one (tests, scripts) it simply runs detached.
 * Errors are swallowed — this is for metering, shadow evals, and emails, never for anything the
 * caller needs. Tests drain with `drainDeferred()`. Lives on its own so modules deep in the auth
 * path (lib/auth/identity.ts) can defer without importing lib/http.ts and its error mapping.
 */
import { after } from "next/server";

const pending = new Set<Promise<void>>();

export function deferWork(work: Promise<unknown> | (() => Promise<unknown>)): void {
  const run = (typeof work === "function" ? Promise.resolve().then(work) : work).then(() => undefined, () => undefined);
  const tracked: Promise<void> = run.finally(() => { pending.delete(tracked); });
  pending.add(tracked);
  try {
    after(() => tracked);
  } catch {
    // Not inside a Next request: nothing to attach to; `tracked` is already running.
  }
}

export async function drainDeferred(): Promise<void> {
  while (pending.size) await Promise.all([...pending]);
}
