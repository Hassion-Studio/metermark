/** Typed failures for memberships and invitations; the routes map them to JSON, the pages to copy. */
import { NextResponse } from "next/server";

export type TeamErrorCode =
  | "forbidden"        // the actor's role cannot do this
  | "company_required" // invitations need a company org, not a personal workspace
  | "invalid_request"  // bad email, role, or name
  | "not_found"
  | "conflict"         // already a member
  | "last_owner"       // the org would be left without an owner
  | "self";            // you cannot change or remove yourself here

export class TeamError extends Error {
  constructor(public readonly code: TeamErrorCode, message: string, public readonly status: 400 | 403 | 404 | 409) {
    super(message);
    this.name = "TeamError";
  }
}

export function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });
}

/** Messages here are ours (static) or the safe copy a TeamError carries; nothing echoes input. */
export function teamErrorResponse(err: unknown): NextResponse {
  if (err instanceof TeamError) {
    return json({ error: err.code, message: err.message }, err.status);
  }
  console.error("team: unexpected error", err instanceof Error ? err.name : typeof err);
  return json({ error: "internal", message: "Something went wrong." }, 500);
}
