import { describe, expect, test } from "bun:test";
import { QUOTA_BANNER_FROM, quotaBannerState } from "@/components/dashboard/QuotaBanner";
import { monthlyLimit } from "@/lib/plans";

const q = (used: number, limit: number | null) => ({ used, limit, resets_at: "2026-10-01T00:00:00.000Z" });

describe("quota banner", () => {
  test("appears from 80% of the cap and switches to paused at the cap", () => {
    expect([0, 39, 40, 49, 50, 53].map((n) => quotaBannerState(q(n, 50)))).toEqual(["hidden", "hidden", "warning", "warning", "paused", "paused"]);
    expect(QUOTA_BANNER_FROM).toBe(0.8);
  });
  test("never shows without a cap", () => {
    expect(quotaBannerState(q(500, null))).toBe("hidden");
    expect(quotaBannerState(q(1, 0))).toBe("hidden");
  });
});

describe("monthlyLimit", () => {
  test("no cap unless the operator sets one; an org's own override wins", () => {
    expect(monthlyLimit(null, {})).toBeNull();
    expect(monthlyLimit(null, { CLASSIFY_MONTHLY_LIMIT: "500" })).toBe(500);
    expect(monthlyLimit(20, { CLASSIFY_MONTHLY_LIMIT: "500" })).toBe(20);
    for (const bad of ["", " ", "abc", "-1", "1.5"]) expect(monthlyLimit(null, { CLASSIFY_MONTHLY_LIMIT: bad })).toBeNull();
  });
});
