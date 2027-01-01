"use client";
import { useEffect, useState } from "react";
import { generateDemo } from "@/lib/dashboard/demo-data";
import type { Dataset } from "@/lib/dashboard/types";
import { DashboardApp } from "./DashboardApp";

/**
 * The public demo: the synthetic org generated in the browser, anchored to the viewer's local
 * "now" so the 7/30/90-day windows always have data and every screenshot agrees.
 */
export function DemoDashboard() {
  const [ds, setDs] = useState<Dataset | null>(null);
  useEffect(() => { setDs(generateDemo(new Date())); }, []);
  if (!ds) {
    return <div className="lg"><div className="lg-shell"><aside className="lg-rail" /><main className="lg-main lg-skeleton" aria-busy="true" aria-label="Loading the demo ledger"><div style={{ height: 120 }} /><div style={{ height: 320 }} /><div style={{ height: 240 }} /></main></div></div>;
  }
  return <DashboardApp dataset={ds} />;
}
