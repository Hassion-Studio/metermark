import { DemoDashboard } from "@/components/dashboard/DemoDashboard";

/**
 * /demo — the product on a synthetic org, public and unauthenticated. The same components render
 * the signed-in /dashboard; only the data source differs (generateDemo here, Postgres there).
 */
export default function DemoPage() {
  return <DemoDashboard />;
}
