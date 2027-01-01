import type { Metadata } from "next";
import { DM_Sans, Geist_Mono, Inter } from "next/font/google";
import { redirect } from "next/navigation";
import { getViewer } from "@/lib/auth/viewer";
import { orgQuota } from "@/lib/auth/account";
import { QuotaBanner } from "@/components/dashboard/QuotaBanner";
import "./dashboard.css";
import "./ledger.css";

// Inter is the workhorse (400 body, 500 emphasis, 600 labels) and, at weight 500 with tight tracking,
// stands in for Satoshi on display sizes. Geist Mono carries code, ids, and the receipt ledger.
const inter = Inter({ weight: ["400", "500", "600"], subsets: ["latin"], variable: "--font-inter", display: "swap" });
const geistMono = Geist_Mono({ weight: ["400", "500"], subsets: ["latin"], variable: "--font-geist-mono", display: "swap" });
// DM Sans carries the Ledger dashboard (components/ledger); Inter stays for the pages still on the older shell.
const dmSans = DM_Sans({ weight: ["400", "500", "700"], subsets: ["latin"], variable: "--font-dm-sans", display: "swap" });

const TITLE = "Metermark — Dashboard";
const DESCRIPTION = "Your organization's AI usage ledger: spend itemized by kind of work, leverage, coverage, and the privacy receipt. Sign in required; the public demo lives at /demo.";

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: "/dashboard" },
  openGraph: { title: TITLE, description: DESCRIPTION, type: "website", siteName: "Metermark" },
  // Signed-in product surface — never indexed.
  robots: { index: false, follow: true, googleBot: { index: false, follow: true } },
};

// The auth gate reads the session per request; never prerender this segment.
export const dynamic = "force-dynamic";

// Applies a saved theme before the dashboard paints so a dark-mode viewer never sees a light flash.
const THEME_FLAG = "try{var t=localStorage.getItem('mm-theme');if(t==='dark'||t==='light')document.documentElement.setAttribute('data-theme',t)}catch(e){}";

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  // Auth gate: the session cookie, or AUTH_DEV_BYPASS locally. Signed out → sign in, back here after.
  const viewer = await getViewer();
  if (!viewer) redirect("/auth/login?returnTo=/dashboard");
  // Only when the operator capped classification: a strip across every dashboard page from 80% of the month's cap.
  const quota = await orgQuota(viewer.org);
  return (
    <div className={`${inter.variable} ${geistMono.variable} ${dmSans.variable}`}>
      <script dangerouslySetInnerHTML={{ __html: THEME_FLAG }} />
      <QuotaBanner quota={quota} />
      {children}
    </div>
  );
}
