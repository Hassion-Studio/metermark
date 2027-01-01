"use client";
import { createContext, useContext } from "react";
import type { Dataset, SessionRecord } from "@/lib/dashboard/types";
import type { Stats } from "@/lib/dashboard/stats";
import { tierOf } from "@/lib/dashboard/pricing";

/** Every chart click lands here; the session table reads it. */
export interface Filters {
  intent?: string; project?: string; harness?: string; vendor?: string; person?: string; work?: string; model?: string; tier?: string;
  dow?: number; hour?: number; topic?: string; source?: string; basis?: string; unlabeled?: boolean; from?: string; to?: string;
  /** An org dimension value, `key=value`; `key=` for sessions that dimension left unassigned. */
  label?: string;
}

export function applyFilters(ss: SessionRecord[], f: Filters): SessionRecord[] {
  return ss.filter((s) =>
    (f.intent == null || s.intent === f.intent) &&
    (!f.unlabeled || s.intent == null) &&
    (f.project == null || (s.project ?? "(unmapped)") === f.project) &&
    (f.harness == null || s.harness === f.harness) &&
    (f.vendor == null || s.vendor === f.vendor) &&
    (f.person == null || s.user_email === f.person) &&
    (f.work == null || (s.work_relatedness ?? "unlabeled") === f.work) &&
    (f.model == null || s.primary_model === f.model) &&
    (f.tier == null || tierOf(s.primary_model) === f.tier) &&
    (f.dow == null || new Date(s.started_at).getDay() === f.dow) &&
    (f.hour == null || new Date(s.started_at).getHours() === f.hour) &&
    (f.topic == null || s.topics.includes(f.topic)) &&
    (f.source == null || s.source === f.source) &&
    (f.basis == null || s.cost_basis === f.basis) &&
    (f.from == null || s.started_at >= f.from) &&
    (f.to == null || s.started_at < f.to) &&
    (f.label == null || (s.labels?.[f.label.split("=")[0]]?.v ?? "") === (f.label.split("=")[1] ?? "")));
}

export interface DashApi {
  ds: Dataset;
  st: Stats;
  filters: Filters;
  /** Replace the table filter with these keys (chart click) and scroll the table into view. */
  filter: (f: Filters) => void;
  setFilters: (f: Filters) => void;
  openSession: (id: string) => void;
  correct: (id: string, field: "intent" | "work_relatedness", value: string, note: string | null) => void;
}

export const DashCtx = createContext<DashApi | null>(null);
export function useDash(): DashApi {
  const v = useContext(DashCtx);
  if (!v) throw new Error("DashCtx missing");
  return v;
}
