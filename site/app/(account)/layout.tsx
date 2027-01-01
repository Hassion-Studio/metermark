import type { Metadata } from "next";
import "@/app/dashboard/dashboard.css";
import "./account.css";

/**
 * Account pages (/settings) share the dashboard's stylesheet and a
 * single-column shell (AccountShell). Each page gates itself with getViewer().
 */
export const metadata: Metadata = {
  title: { default: "Account", template: "%s — Metermark" },
  robots: { index: false, follow: false },
};

// Same as the dashboard: apply a saved theme before first paint.
const THEME_FLAG = "try{var t=localStorage.getItem('mm-theme');if(t==='dark'||t==='light')document.documentElement.setAttribute('data-theme',t)}catch(e){}";

export default function AccountLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: THEME_FLAG }} />
      {children}
    </>
  );
}
