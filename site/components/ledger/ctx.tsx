"use client";
import { createContext, useContext, useEffect, useState } from "react";
import type { PeriodKey } from "@/lib/dashboard/stats";
import type { Dataset } from "@/lib/dashboard/types";
import type { Basis, Facts, MeFacts } from "@/lib/ledger/facts";
import type { Action, Ctx } from "@/lib/ledger/cards";
import type { AnswerKey } from "@/lib/ledger/screens";
import type { SavedView, Board, ViewScope } from "@/lib/ledger/boards";
import type { Filters } from "@/components/dashboard/ctx";
import type { Dimension } from "@metermark/core/dimensions";

/** Every screen is a hash route, so back, refresh and a pasted link all land where they were. */
export type Route =
  | { v: "overview" } | { v: "sessions" } | { v: "session"; id: string } | { v: "answer"; key: AnswerKey }
  | { v: "people" } | { v: "person"; email: string } | { v: "build"; key: string | null } | { v: "cards" } | { v: "start" } | { v: "labels" };

const ANSWER_KEYS = new Set(["adoption", "cost", "mix", "thinking", "trust", "you"]);
/** Anchors from the previous dashboard, so old links still open the right answer. */
const LEGACY: Record<string, Route> = { receipt: { v: "overview" }, spend: { v: "answer", key: "cost" }, thinking: { v: "answer", key: "thinking" }, people: { v: "answer", key: "adoption" }, work: { v: "answer", key: "mix" }, sessions: { v: "sessions" }, team: { v: "answer", key: "trust" }, coverage: { v: "answer", key: "trust" } };

export function parseRoute(hash: string): Route {
  const h = hash.replace(/^#\/?/, "");
  if (!h) return { v: "overview" };
  if (!hash.startsWith("#/") && LEGACY[h]) return LEGACY[h];
  const [a, ...rest] = h.split("/");
  const b = rest.length ? decodeURIComponent(rest.join("/")) : null;
  if (ANSWER_KEYS.has(a)) return { v: "answer", key: a as AnswerKey };
  if (a === "sessions") return { v: "sessions" };
  if (a === "session" && b) return { v: "session", id: b };
  if (a === "people") return b ? { v: "person", email: b } : { v: "people" };
  if (a === "build") return { v: "build", key: b };
  if (a === "cards") return { v: "cards" };
  if (a === "start") return { v: "start" };
  if (a === "labels") return { v: "labels" };
  return { v: "overview" };
}
export function routeHash(r: Route): string {
  switch (r.v) {
    case "overview": return "#/";
    case "answer": return `#/${r.key}`;
    case "session": return `#/session/${encodeURIComponent(r.id)}`;
    case "person": return `#/people/${encodeURIComponent(r.email)}`;
    case "build": return r.key ? `#/build/${encodeURIComponent(r.key)}` : "#/build";
    default: return `#/${r.v}`;
  }
}

/**
 * The app's router. Standalone it is the URL hash; embedded in another page (`local`) it is plain state,
 * so clicking around the embed never touches the host page's URL or scroll — `scrollTo` scrolls the embed.
 */
export function useHashRoute(local?: { initial: Route; scrollTo: () => void }): [Route, (r: Route) => void] {
  const [route, setRoute] = useState<Route>(local?.initial ?? { v: "overview" });
  useEffect(() => {
    if (local) return;
    const read = () => setRoute(parseRoute(window.location.hash));
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const go = (r: Route) => {
    if (local) { setRoute(r); local.scrollTo(); return; }
    const h = routeHash(r);
    if (window.location.hash !== h) window.location.hash = h; else setRoute(r);
    window.scrollTo(0, 0);
  };
  return [route, go];
}

export interface LedgerApi {
  ds: Dataset; f: Facts; basis: Basis; setBasis: (b: Basis) => void; period: PeriodKey; setPeriod: (p: PeriodKey) => void;
  route: Route; go: (r: Route) => void; act: (a: Action) => void;
  /** the viewer's own week, when there is one */
  me: MeFacts | null; ctx: Ctx;
  filters: Filters; setFilters: (f: Filters) => void;
  views: SavedView[];
  /** Create a view, or update `id` in place. Rejects with the server's message when it refuses. */
  saveView: (b: Board, scope: ViewScope, id?: string) => Promise<SavedView>;
  deleteView: (id: string) => Promise<void>;
  /** true when views live on the server and can be shared; false on the demo (this browser only) */
  sharedViews: boolean;
  correct: (id: string, field: "intent" | "work_relatedness" | `label:${string}`, value: string, note: string | null) => void;
  /** Demo and sample data only: apply a label schema to the in-memory org, as a publish would. */
  publishLocal: (dims: Dimension[]) => void;
  sample: boolean; demo: boolean; admin: boolean;
}
export const LedgerCtx = createContext<LedgerApi | null>(null);
export function useLedger(): LedgerApi {
  const v = useContext(LedgerCtx);
  if (!v) throw new Error("LedgerCtx missing");
  return v;
}
