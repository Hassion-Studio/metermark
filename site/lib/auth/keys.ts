/**
 * API key generation and hashing. Plaintext keys are shown once; only the sha256 is stored.
 *
 * Two kinds share the `api_keys` table, told apart by their prefix and the `scopes` column:
 *   mm_live_… / mm_test_…   an API key: acts with its creator's role, may read and upload (scopes: [])
 *   mm_enroll_…             an enrollment key (docs/mdm.md §2): a machine credential that may upload
 *                           sessions and classify, nothing else (scopes: ["ingest"]); it names no
 *                           person and survives its creator leaving the org
 */
import { createHash, randomBytes } from "node:crypto";
import type { KeyScope } from "@metermark/core/wire";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

export const ENROLLMENT_PREFIX = "mm_enroll_";
/** The `scopes` value that marks an enrollment key. */
export const INGEST_SCOPE = "ingest";

export function keyPrefix(scope: KeyScope = "full"): string {
  if (scope === "ingest") return ENROLLMENT_PREFIX;
  return process.env.NODE_ENV === "production" ? "mm_live_" : "mm_test_";
}

export function generateApiKey(scope: KeyScope = "full"): { key: string; prefix: string; hash: string; scopes: string[] } {
  const bytes = randomBytes(32);
  let body = "";
  for (const b of bytes) body += ALPHABET[b % ALPHABET.length];
  const key = keyPrefix(scope) + body;
  return { key, prefix: key.slice(0, 12), hash: hashApiKey(key), scopes: scopesFor(scope) };
}

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/** Any bearer that is one of ours (API key or enrollment key), as opposed to a JWT. */
export function looksLikeApiKey(token: string): boolean {
  return /^mm_(live|test|enroll)_[A-Za-z0-9]{32}$/.test(token);
}

export function looksLikeEnrollmentKey(token: string): boolean {
  return /^mm_enroll_[A-Za-z0-9]{32}$/.test(token);
}

export function scopesFor(scope: KeyScope): string[] {
  return scope === "ingest" ? [INGEST_SCOPE] : [];
}

/** What a stored row may do. */
export function scopeOfKey(row: { scopes: string[] | null }): KeyScope {
  return row.scopes?.includes(INGEST_SCOPE) ? "ingest" : "full";
}
