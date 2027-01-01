/**
 * Response helpers for the endpoint routes. Every error is the `ApiError` shape from
 * `@metermark/core/wire`, and no message ever carries a value from the request.
 */
import { NextResponse } from "next/server";
import type { ApiError, ApiErrorCode, Quota } from "@metermark/core/wire";
import { AuthError } from "./request";

export const NO_STORE = { "cache-control": "no-store" } as const;

export function apiError(status: number, error: ApiErrorCode, message: string, quota?: Quota): NextResponse<ApiError> {
  const body: ApiError = quota ? { error, message, quota } : { error, message };
  return NextResponse.json(body, { status, headers: NO_STORE });
}

/** Map a thrown error to a response. AuthError messages are ours (static); anything else is reported generically. */
export function errorResponse(err: unknown): NextResponse<ApiError> {
  if (err instanceof AuthError) {
    return apiError(err.status, err.status === 401 ? "unauthenticated" : "forbidden", err.message);
  }
  // Message only: pg puts offending values in `detail`, not `message`, and our own errors carry none.
  console.error("[api] unhandled error:", err instanceof Error ? err.message : "unknown error");
  return apiError(500, "internal", "internal error");
}
