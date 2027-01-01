/**
 * Shadow mode: answer from the primary, run the secondary on the same call without blocking, and
 * hand both raw replies to a callback (the classify service writes them to `eval_runs`).
 *
 * A shadow failure never affects the response: the callback still fires with `shadowRaw: null`
 * and `failed: true` so failure rate is measurable. `settled()` resolves once every in-flight
 * shadow call has completed — the route hands it to Next's `after()`, tests await it directly.
 */
import type { ModelBackend, ModelCall, ModelResult } from "./types";

export interface ShadowEvent {
  primaryRaw: unknown;
  shadowRaw: unknown | null;
  primaryModel: string;
  shadowModel: string;
  failed: boolean;
}

export type OnShadow = (ev: ShadowEvent, call: ModelCall) => void | Promise<void>;

export interface ShadowedBackend extends ModelBackend {
  readonly primary: ModelBackend;
  readonly secondary: ModelBackend;
  settled(): Promise<void>;
}

export function shadow(primary: ModelBackend, secondary: ModelBackend, onShadow: OnShadow): ShadowedBackend {
  const inflight = new Set<Promise<void>>();

  return {
    name: primary.name,
    model: primary.model,
    primary,
    secondary,
    async classify(c: ModelCall): Promise<ModelResult> {
      const p = await primary.classify(c);
      const run: Promise<void> = secondary
        .classify(c)
        .then(
          (s) => onShadow({ primaryRaw: p.raw, shadowRaw: s.raw, primaryModel: p.model, shadowModel: s.model, failed: false }, c),
          () => onShadow({ primaryRaw: p.raw, shadowRaw: null, primaryModel: p.model, shadowModel: secondary.model ?? secondary.name, failed: true }, c),
        )
        .catch(() => { /* the callback's own failure must not surface anywhere */ })
        .finally(() => { inflight.delete(run); });
      inflight.add(run);
      return p;
    },
    async settled(): Promise<void> {
      while (inflight.size) await Promise.all([...inflight]);
    },
  };
}
