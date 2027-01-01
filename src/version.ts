/**
 * The agent's version. Baked at build time (`--define METERMARK_VERSION='"0.1.0"'`, see scripts/release.ts);
 * "dev" when running from source, so a checkout never pretends to be a release.
 */
declare const METERMARK_VERSION: string | undefined;
export const VERSION: string = typeof METERMARK_VERSION === "string" && METERMARK_VERSION ? METERMARK_VERSION : "dev";

/** Numeric semver compare: negative when a < b, 0 when equal, positive when a > b. Pre-release tags sort below the release. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, pre] = v.replace(/^v/, "").split("-", 2);
    return { nums: core.split(".").map((n) => Number.parseInt(n, 10) || 0), pre: pre ?? null };
  };
  const x = parse(a), y = parse(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i += 1) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d !== 0) return d;
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === null) return 1;
  if (y.pre === null) return -1;
  return x.pre < y.pre ? -1 : 1;
}
