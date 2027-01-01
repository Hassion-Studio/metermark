/** Formatting: money as $1.2k / $3.4M, counts compact, every timestamp local. */
export const fmtUsd = (n: number, opts: { cents?: boolean } = {}): string => {
  const v = Number(n || 0);
  const abs = Math.abs(v);
  if (abs >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
  if (abs >= 1e4) return `$${(v / 1e3).toFixed(1)}k`;
  if (abs >= 1e3 && !opts.cents) return `$${(v / 1e3).toFixed(2)}k`;
  if (opts.cents || abs < 100) return `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return `$${v.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
};
/** Ledger style: always two decimals with thousands separators. */
export const fmtLedger = (n: number): string => `$${Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const fmtNum = (n: number): string => {
  const v = Number(n || 0);
  if (Math.abs(v) >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (Math.abs(v) >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (Math.abs(v) >= 1e4) return `${(v / 1e3).toFixed(1)}k`;
  return v.toLocaleString("en-US", { maximumFractionDigits: 0 });
};
export const fmtPct = (x: number, digits = 0): string => `${(x * 100).toFixed(digits)}%`;
export const fmtSigned = (x: number, digits = 0, suffix = "%"): string => `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(digits)}${suffix}`;
export const fmtHrs = (ms: number): string => {
  const h = ms / 3.6e6;
  if (h >= 100) return `${Math.round(h)} h`;
  if (h >= 10) return `${h.toFixed(0)} h`;
  if (h >= 1) return `${h.toFixed(1)} h`;
  return `${Math.round(ms / 6e4)} min`;
};
export const fmtMin = (ms: number): string => {
  const m = ms / 6e4;
  if (m >= 90) return `${(m / 60).toFixed(1)} h`;
  return `${Math.round(m)} min`;
};
export const fmtDur = (s: number): string => (s >= 3600 ? `${(s / 3600).toFixed(1)} h` : `${Math.max(1, Math.round(s / 60))} min`);
export const fmtDate = (iso: string | Date, o: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" }): string => new Date(iso).toLocaleDateString(undefined, o);
export const fmtDateTime = (iso: string | Date): string => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
export const fmtTime = (iso: string | Date): string => new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
export const fmtHour = (h: number): string => (h === 0 ? "12a" : h < 12 ? `${h}a` : h === 12 ? "12p" : `${h - 12}p`);
export const fmtBytes = (b: number): string => (b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : b >= 1e3 ? `${(b / 1e3).toFixed(1)} KB` : `${Math.round(b)} B`);
export const initials = (name: string): string => name.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
export const dayKey = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
export const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
