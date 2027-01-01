/**
 * Environment and home-directory naming, in one place.
 *
 * The product is Metermark and so is the command (`metermark`), the home directory and the
 * environment prefix (`METERMARK_*`). The home directory is `~/.metermark` on macOS and Linux and
 * `%LOCALAPPDATA%\Metermark` on Windows, where per-user application data belongs.
 */
import { homedir } from "node:os";
import { join } from "node:path";

export const ENV_PREFIX = "METERMARK_";

/** `METERMARK_<name>`, or undefined; an empty string counts as unset. */
export function envVar(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const v = env[ENV_PREFIX + name];
  return v !== undefined && v !== "" ? v : undefined;
}

/**
 * The agent's home: `METERMARK_HOME` when set (the shell installer honours the same variable, so an
 * install under a custom prefix is uninstalled from there too), else `~/.metermark`, or
 * `%LOCALAPPDATA%\Metermark` on Windows.
 */
export function homeDir(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const explicit = envVar("HOME", env);
  if (explicit) return explicit;
  if (platform === "win32") return join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "Metermark");
  return join(home, ".metermark");
}

/** The executable's file name: `metermark`, or `metermark.exe` on Windows. */
export function binaryName(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "metermark.exe" : "metermark";
}
