import type { Quota } from "@metermark/core/wire";

/** From this share of the cap the banner appears; at the cap itself the copy changes to "paused". */
export const QUOTA_BANNER_FROM = 0.8;

/** Nothing without a cap (the default); a strip from 80% of CLASSIFY_MONTHLY_LIMIT, and "paused" at 100%. */
export function quotaBannerState(quota: Quota): "hidden" | "warning" | "paused" {
  if (quota.limit == null || quota.limit <= 0) return "hidden";
  if (quota.used >= quota.limit) return "paused";
  return quota.used / quota.limit >= QUOTA_BANNER_FROM ? "warning" : "hidden";
}

export function QuotaBanner({ quota }: { quota: Quota }) {
  const state = quotaBannerState(quota);
  if (state === "hidden") return null;
  const limit = quota.limit as number;
  const resets = new Date(quota.resets_at).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  const n = (x: number) => x.toLocaleString("en-US");
  return (
    <div className={`mm mm-quota-banner ${state}`} role="status" aria-live="polite">
      <p>
        {state === "paused" ? (
          <><strong>Classification is paused.</strong> {n(quota.used)} of {n(limit)} sessions this month are labeled; new sessions keep syncing unlabeled and labeling resumes {resets}.</>
        ) : (
          <><strong>{n(quota.used)} of {n(limit)}</strong> classifications used this month. At {n(limit)} labeling pauses until {resets}.</>
        )}
      </p>
    </div>
  );
}
