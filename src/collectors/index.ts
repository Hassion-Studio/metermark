import type { Collector, Turn } from "./types.ts";
import { claudeCodeCollector } from "./claude-local.ts";
import { codexCollector } from "./codex-local.ts";
import { cursorCollector, cursorCliCollector } from "./cursor-local.ts";
import { chatgptDesktopCollector, copilotCollector, windsurfCollector, geminiCliCollector, claudeDesktopCollector } from "./discovery.ts";

/** Every tap Metermark knows about, in coverage-map order. Session-producing collectors first. */
export const COLLECTORS: Collector[] = [
  claudeCodeCollector,
  codexCollector,
  cursorCollector,
  cursorCliCollector,
  claudeDesktopCollector,
  chatgptDesktopCollector,
  copilotCollector,
  windsurfCollector,
  geminiCliCollector,
];

export const collectorById = (id: string): Collector | undefined => COLLECTORS.find((c) => c.id === id);

/** Dispatch full-turn reads by the record's `source`; empty for taps without a content path. */
export function readTurnsFor(source: string, sourcePath: string): Turn[] {
  const c = collectorById(source);
  return c?.readTurns ? c.readTurns(sourcePath) : [];
}

/** Dispatch prompt re-reads by the record's `source`. */
export function readPromptsFor(source: string, sourcePath: string): string[] {
  const c = collectorById(source);
  return c?.readPrompts ? c.readPrompts(sourcePath) : [];
}
