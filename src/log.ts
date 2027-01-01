/**
 * The agent's log: one line per event, appended to the log file, rotated at ROTATE_BYTES (keeps two
 * old files). Never receives prompt text — callers log counts, ids, and error messages only.
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { logPath } from "./config.ts";

export const ROTATE_BYTES = 4 * 1024 * 1024;
export type Level = "error" | "info" | "debug";
const ORDER: Record<Level, number> = { error: 0, info: 1, debug: 2 };

export interface Logger {
  path: string;
  level: Level;
  log(level: Level, msg: string): void;
  info(msg: string): void;
  error(msg: string): void;
  debug(msg: string): void;
}

export function rotateIfNeeded(path: string, maxBytes = ROTATE_BYTES): boolean {
  if (!existsSync(path) || statSync(path).size < maxBytes) return false;
  const two = `${path}.2`, one = `${path}.1`;
  if (existsSync(two)) unlinkSync(two);
  if (existsSync(one)) renameSync(one, two);
  renameSync(path, one);
  return true;
}

/** A file logger; `echo` also mirrors lines to the console (setup runs in the foreground). */
export function fileLogger(opts: { path?: string; level?: Level; echo?: boolean } = {}): Logger {
  const path = opts.path ?? logPath();
  const level = opts.level ?? "info";
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  rotateIfNeeded(path);
  const write = (lvl: Level, msg: string) => {
    if (ORDER[lvl] > ORDER[level]) return;
    const line = `${new Date().toISOString()} ${lvl.padEnd(5)} ${msg}`;
    try { appendFileSync(path, line + "\n", { mode: 0o600 }); } catch { /* a full disk must not stop the cycle */ }
    if (opts.echo) (lvl === "error" ? console.error : console.log)(msg);
  };
  return {
    path, level,
    log: write,
    info: (m) => write("info", m),
    error: (m) => write("error", m),
    debug: (m) => write("debug", m),
  };
}
