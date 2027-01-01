"use client";

import { useEffect, useState } from "react";

type Theme = "light" | "dark" | "system";
const KEY = "mm-theme";

/** Reads what the pre-paint script in app/layout.tsx already applied. */
function current(): Theme {
  const t = document.documentElement.getAttribute("data-theme");
  return t === "light" || t === "dark" ? t : "system";
}

function apply(t: Theme) {
  const h = document.documentElement;
  if (t === "system") h.removeAttribute("data-theme");
  else h.setAttribute("data-theme", t);
  try {
    if (t === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, t);
  } catch { /* private mode: the choice just doesn't persist */ }
}

/**
 * Light / dark / follow-the-OS. The attribute it sets drives both the marketing tokens in
 * globals.css and the dashboard palette in dashboard.css, which share one contract.
 */
export function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>("system");
  const [ready, setReady] = useState(false);

  useEffect(() => { setTheme(current()); setReady(true); }, []);

  function pick(t: Theme) { setTheme(t); apply(t); }

  // Render the frame server-side but leave the pressed state until mount, so the markup
  // never claims a theme the pre-paint script may have overridden.
  return (
    <div className="theme-toggle" role="group" aria-label="Colour theme">
      {([["light", "Light", "☀"], ["system", "System", "◐"], ["dark", "Dark", "☾"]] as const).map(([id, label, glyph]) => (
        <button
          key={id}
          type="button"
          className={`theme-btn ${ready && theme === id ? "on" : ""}`}
          aria-pressed={ready ? theme === id : undefined}
          title={label}
          onClick={() => pick(id)}
        >
          <span aria-hidden="true">{glyph}</span>
          <span className="sr-only">{label}</span>
        </button>
      ))}
    </div>
  );
}
