/**
 * Boards: a title, a line of context, and card refs from the library. Templates ship here. Anything a
 * person builds is saved as that same JSON — through /api/v1/views on a signed-in org (shareable with
 * their team or the org), in this browser (localStorage `mm-views`) on the public demo — so a saved
 * view re-reads the live numbers every time it opens rather than freezing them.
 */
import type { CardRef } from "./cards";

export interface Board { title: string; sub: string; cards: CardRef[] }
export type ViewScope = "me" | "team" | "org";
/** A saved view: on a signed-in org it comes from /api/v1/views (lib/views/service.ts); on the demo, from this browser. */
export interface SavedView extends Board {
  id: string; savedAt: string; scope: ViewScope; team: string | null;
  owner: { email: string | null; name: string | null } | null; mine: boolean; canEdit: boolean; canDelete: boolean;
}
export const SCOPES: [string, ViewScope, string][] = [
  ["Only me", "me", "Only you can open it. Nobody else, admins included."],
  ["My team", "team", "Everyone on your team in the roster can open it; the numbers they see are still scoped to what they may see."],
  ["Whole org", "org", "Anyone in the org can open it. Per-person pages stay behind their own permissions."],
];

export const TEMPLATES: { key: string; name: string; board: Board }[] = [
  { key: "exec", name: "Weekly exec one-pager", board: { title: "Weekly exec one-pager", sub: "Five facts, one page, no chart you have to study.", cards: [
    { id: "org.sentence" }, { id: "org.outcomes" }, { id: "org.spend" }, { id: "org.active" }, { id: "cost.trend" }, { id: "cost.teams", span: 5 },
  ] } },
  { key: "staff", name: "Staff meeting", board: { title: "A weekly view for my staff meeting", sub: "What shipped, what it cost, who needs help.", cards: [
    { id: "org.sentence" }, { id: "org.spend" }, { id: "org.outcomes" }, { id: "org.needHelp" }, { id: "adoption.leverage", span: 6 }, { id: "adoption.stalled", span: 6 },
  ] } },
  { key: "coaching", name: "Individual coaching", board: { title: "Individual coaching", sub: "One person, five habits, one change to make. Shared with them, not about them.", cards: [
    { id: "me.habits" }, { id: "me.change" }, { id: "me.receipt", span: 5 }, { id: "me.mpp", span: 7 },
  ] } },
  { key: "workmix", name: "Work-mix deep dive", board: { title: "Work-mix deep dive", sub: "What the tokens actually bought, and what is moving.", cards: [
    { id: "mix.intent" }, { id: "mix.topics" }, { id: "mix.when" }, { id: "mix.records" }, { id: "mix.labelled", span: 6 }, { id: "mix.work", span: 6 }, { id: "mix.produced" },
  ] } },
  { key: "spend", name: "Spend review", board: { title: "Spend review", sub: "Where the money went, what caching gave back, and which seats earn their keep.", cards: [
    { id: "cost.receipt" }, { id: "cost.cache" }, { id: "cost.seats" }, { id: "cost.vendor" }, { id: "cost.tier", span: 7 }, { id: "cost.projects" },
  ] } },
];

const KEY = "mm-views";
export function loadViews(): SavedView[] {
  try {
    const raw = localStorage.getItem(KEY); const v = raw ? (JSON.parse(raw) as Partial<SavedView>[]) : [];
    return Array.isArray(v) ? v.filter((x) => x && Array.isArray(x.cards) && x.id && x.title).map((x) => ({ ...local(x as Board, x.id!), savedAt: x.savedAt ?? "" })) : [];
  } catch { return []; }
}
export const local = (b: Board, id: string): SavedView => ({ ...b, id, savedAt: new Date().toISOString(), scope: "me", team: null, owner: null, mine: true, canEdit: true, canDelete: true });

interface ApiView { id: string; title: string; sub: string; cards: CardRef[]; scope: ViewScope; team: string | null; owner: SavedView["owner"]; mine: boolean; can_edit: boolean; can_delete: boolean; updated_at: string }
const fromApi = (v: ApiView): SavedView => ({ id: v.id, title: v.title, sub: v.sub, cards: v.cards, scope: v.scope, team: v.team, owner: v.owner, mine: v.mine, canEdit: v.can_edit, canDelete: v.can_delete, savedAt: v.updated_at });
async function call(path: string, init: RequestInit): Promise<Response> {
  const res = await fetch(path, { credentials: "same-origin", ...init, headers: { accept: "application/json", ...(init.body ? { "content-type": "application/json" } : {}) } });
  if (!res.ok) { let msg = `HTTP ${res.status}`; try { msg = ((await res.json()) as { message?: string }).message ?? msg; } catch { /* not JSON */ } throw new Error(msg); }
  return res;
}
/** The signed-in org's views, over the API. */
export const remoteViews = {
  list: async (): Promise<SavedView[]> => ((await (await call("/api/v1/views", { method: "GET" })).json()) as ApiView[]).map(fromApi),
  create: async (b: Board, scope: ViewScope): Promise<SavedView> => fromApi(await (await call("/api/v1/views", { method: "POST", body: JSON.stringify({ name: b.title, sub: b.sub, cards: b.cards, scope }) })).json()),
  update: async (id: string, b: Board, scope: ViewScope): Promise<SavedView> => fromApi(await (await call(`/api/v1/views?id=${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ name: b.title, sub: b.sub, cards: b.cards, scope }) })).json()),
  remove: async (id: string): Promise<void> => { await call(`/api/v1/views?id=${encodeURIComponent(id)}`, { method: "DELETE" }); },
};

export function storeViews(views: SavedView[]): void {
  try { localStorage.setItem(KEY, JSON.stringify(views)); } catch { /* storage unavailable: the view lives for this tab only */ }
}
