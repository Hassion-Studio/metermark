import type { Metadata, Viewport } from "next";
import { Anton, DM_Sans, Geist_Mono, Inter } from "next/font/google";
import { appBaseUrl } from "@/lib/urls";
import "./globals.css";

// Anton carries display type: a single ultrabold condensed cut, set all-caps at 0.92 leading. DM Sans is
// the body face, and the Ledger dashboard's (/demo, /dashboard).
const anton = Anton({ weight: "400", subsets: ["latin"], variable: "--font-anton", display: "swap" });
const dm = DM_Sans({ weight: ["400", "500", "700"], subsets: ["latin"], variable: "--font-dm", display: "swap" });
const inter = Inter({ weight: ["400", "500", "600"], subsets: ["latin"], variable: "--font-inter", display: "swap" });
const geistMono = Geist_Mono({ weight: ["400", "500"], subsets: ["latin"], variable: "--font-geist-mono", display: "swap" });

export const metadata: Metadata = {
  metadataBase: new URL(appBaseUrl()),
  title: { default: "Metermark", template: "%s — Metermark" },
  description: "Self-hosted analytics for AI coding tools: who uses them, what they cost, and what came out of it.",
  applicationName: "Metermark",
  formatDetection: { telephone: false, address: false, email: false },
  // One team's own install: never indexed.
  robots: { index: false, follow: false },
};

export const viewport: Viewport = { themeColor: "#e2e2df", colorScheme: "light" };

// Restore a saved theme before first paint, or the page flashes the OS theme first. Only 'light'/'dark'
// are honoured; anything else means "follow the OS". The attribute lands outside React, hence
// suppressHydrationWarning on <html>.
const THEME_FLAG = "try{var t=localStorage.getItem('mm-theme');if(t==='light'||t==='dark')document.documentElement.setAttribute('data-theme',t)}catch(e){}";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${anton.variable} ${dm.variable} ${inter.variable} ${geistMono.variable}`} suppressHydrationWarning>
      <head><script dangerouslySetInnerHTML={{ __html: THEME_FLAG }} /></head>
      <body>{children}</body>
    </html>
  );
}
