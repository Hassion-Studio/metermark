import type { Poller } from "./types.ts";
import { cursorAdminPoller } from "./cursor-admin.ts";
import { anthropicAnalyticsPoller } from "./anthropic-admin.ts";

/** Every org-tier tap Metermark knows about. Copilot Metrics is next. */
export const POLLERS: Poller[] = [cursorAdminPoller, anthropicAnalyticsPoller];

export const pollerById = (id: string): Poller | undefined => POLLERS.find((p) => p.id === id);
