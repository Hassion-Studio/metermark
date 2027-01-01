import type { Metadata } from "next";
import { DM_Sans, Geist_Mono, Inter } from "next/font/google";
import "../dashboard/dashboard.css";
import "../dashboard/ledger.css";

// Same faces as the signed-in dashboard: Inter for text, Geist Mono for code, ids and the receipt ledger.
const inter = Inter({ weight: ["400", "500", "600"], subsets: ["latin"], variable: "--font-inter", display: "swap" });
const geistMono = Geist_Mono({ weight: ["400", "500"], subsets: ["latin"], variable: "--font-geist-mono", display: "swap" });
// DM Sans carries the Ledger dashboard (components/ledger); Inter stays for the pages still on the older shell.
const dmSans = DM_Sans({ weight: ["400", "500", "700"], subsets: ["latin"], variable: "--font-dm-sans", display: "swap" });

const TITLE = "Metermark — Live demo dashboard";
const DESCRIPTION = "Know what your AI spend buys. A demo of the Metermark dashboard on a synthetic 28-person org: spend itemized by kind of work, leverage, coverage, and the privacy receipt.";

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: "/demo" },
  openGraph: { title: TITLE, description: DESCRIPTION, type: "website", siteName: "Metermark" },
  // Synthetic demo data on a page that changes shape often — reachable, not indexed.
  robots: { index: false, follow: true, googleBot: { index: false, follow: true } },
};

// Applies a saved theme before the dashboard paints so a dark-mode viewer never sees a light flash.
const THEME_FLAG = "try{var t=localStorage.getItem('mm-theme');if(t==='dark'||t==='light')document.documentElement.setAttribute('data-theme',t)}catch(e){}";

export default function DemoLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className={`${inter.variable} ${geistMono.variable} ${dmSans.variable}`}>
      <script dangerouslySetInnerHTML={{ __html: THEME_FLAG }} />
      {children}
    </div>
  );
}
