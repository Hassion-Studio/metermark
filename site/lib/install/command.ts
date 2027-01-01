/** The one-line installers, for one server. Served by app/install and app/install.ps1. Safe to import from the browser. */
/** What the command does, in one line, for the dashboard card and the API/MCP hint. */
export const INSTALL_WHAT = "installs the Metermark agent in your home folder, asks for an API key, imports your Claude Code, Codex and Cursor history, and keeps syncing every 15 minutes";

const trim = (base: string) => base.replace(/\/+$/, "");
export const installCommand = (base: string): string => `curl -fsSL ${trim(base)}/install | sh`;
export const installCommandWindows = (base: string): string => `irm ${trim(base)}/install.ps1 | iex`;
