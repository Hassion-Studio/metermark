/**
 * Discovery-only taps: tools that leave a footprint on the machine but no usage data we can
 * price or classify locally. They appear on the coverage map as present/absent with the honest
 * depth grade and the API that would fill the gap. This is the "we can see it exists" tier.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Collector, Discovery } from "./types.ts";

/** Where an Electron app keeps its user data: Application Support on macOS, %APPDATA% on Windows, XDG config elsewhere. */
export const appSupport = (name: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): string =>
  platform === "darwin" ? join(home, "Library", "Application Support", name)
    : platform === "win32" ? join(env.APPDATA ?? join(home, "AppData", "Roaming"), name)
      : join(env.XDG_CONFIG_HOME ?? join(home, ".config"), name);

function probe(paths: string[]): { found: string[]; last: string | null } {
  const found = paths.filter((p) => existsSync(p)); let last: string | null = null;
  for (const p of found) { try { const m = statSync(p).mtime.toISOString(); if (!last || m > last) last = m; } catch { /* ignore */ } }
  return { found, last };
}

function discoveryOnly(id: string, label: string, vendor: Collector["vendor"], harness: string, tap: string, paths: string[], depth: Discovery["depth"], note: string): Collector {
  return {
    id, label, vendor, harness, tap,
    discover(): Discovery {
      const { found, last } = probe(paths);
      return { present: found.length > 0, locations: found.length ? found : paths.slice(0, 1), identities: [], sessions_on_disk: 0, depth: found.length ? depth : "none", note, last_seen: last };
    },
  };
}

export const chatgptDesktopCollector = discoveryOnly("chatgpt-desktop", "ChatGPT · desktop app", "openai", "chatgpt", "App presence only",
  [appSupport("com.openai.chat"), appSupport("ChatGPT")], "none",
  "The desktop app keeps no usage or content locally. Per-user usage needs ChatGPT Enterprise's Compliance Logs Platform (org admin); personal accounts are dark.");

export const copilotCollector = discoveryOnly("copilot", "GitHub Copilot", "github", "copilot", "VS Code extension presence",
  [join(homedir(), ".vscode", "extensions"), appSupport("Code")], "none",
  "No token or cost data is written locally. Org-level per-user daily metrics come from the Copilot Metrics API; no content path exists on any surface.");

export const windsurfCollector = discoveryOnly("windsurf", "Windsurf", "unknown", "windsurf", "App presence only",
  [appSupport("Windsurf"), join(homedir(), ".codeium", "windsurf"), join(homedir(), ".windsurf")], "none",
  "Local state is present but conversation and usage data are not in a documented, stable format. Enterprise analytics API is the supported tap.");

export const geminiCliCollector = discoveryOnly("gemini-cli", "Gemini CLI", "google", "gemini-cli", "Local session logs (~/.gemini)",
  [join(homedir(), ".gemini")], "content",
  "Not installed here. When present, its OpenTelemetry (settings.json) emits gen_ai.* events with prompts on by default; a file-exporter tap is the plan.");

export const claudeDesktopCollector = discoveryOnly("claude-desktop", "Claude · desktop app", "anthropic", "claude-desktop", "App presence only",
  [appSupport("Claude")], "none",
  "Chat content and usage live server-side. Enterprise plans expose them through Anthropic's Compliance API; Cowork adds server-side OTel.");

/** Detect the Copilot extension specifically, so presence means the tool, not just VS Code. */
export function copilotInstalled(): boolean {
  const ext = join(homedir(), ".vscode", "extensions");
  try { return readdirSync(ext).some((e) => /^github\.copilot/i.test(e)); } catch { return false; }
}
