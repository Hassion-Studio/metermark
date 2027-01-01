"use client";
import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";

interface TipState { node: ReactNode; x: number; y: number }
interface TipApi { show: (x: number, y: number, node: ReactNode) => void; hide: () => void }
const Ctx = createContext<TipApi>({ show: () => {}, hide: () => {} });

/** One fixed tooltip for the whole dashboard. Content is React nodes, never HTML strings. */
export function TooltipProvider({ children }: { children: ReactNode }) {
  const [tip, setTip] = useState<TipState | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: 0, top: 0 });
  const show = useCallback((x: number, y: number, node: ReactNode) => setTip({ node, x, y }), []);
  const hide = useCallback(() => setTip(null), []);
  useLayoutEffect(() => {
    if (!tip || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    let left = tip.x + 14, top = tip.y + 14;
    if (left + r.width > window.innerWidth - 8) left = Math.max(8, tip.x - r.width - 14);
    if (top + r.height > window.innerHeight - 8) top = Math.max(8, tip.y - r.height - 14);
    setPos({ left, top });
  }, [tip]);
  return (
    <Ctx.Provider value={{ show, hide }}>
      {children}
      {tip ? <div ref={ref} className="mm-tip" role="tooltip" style={{ left: pos.left, top: pos.top }}>{tip.node}</div> : null}
    </Ctx.Provider>
  );
}

export function useTip() {
  const api = useContext(Ctx);
  /** Spread onto any element: hover and keyboard focus show the same content. */
  const bind = useCallback((node: ReactNode | (() => ReactNode)) => ({
    onPointerEnter: (e: React.PointerEvent) => api.show(e.clientX, e.clientY, typeof node === "function" ? node() : node),
    onPointerMove: (e: React.PointerEvent) => api.show(e.clientX, e.clientY, typeof node === "function" ? node() : node),
    onPointerLeave: () => api.hide(),
    onFocus: (e: React.FocusEvent) => { const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); api.show(r.left + r.width / 2, r.top + r.height / 2, typeof node === "function" ? node() : node); },
    onBlur: () => api.hide(),
  }), [api]);
  return { ...api, bind };
}

/** Standard tooltip body: values lead, labels follow, a short line key carries series identity. */
export function Tip({ title, rows, note }: { title?: ReactNode; rows?: [string, string, string?][]; note?: ReactNode }) {
  return (
    <div>
      {title ? <div className="h">{title}</div> : null}
      {rows?.map(([label, value, color], i) => (
        <div className="row" key={i}><span>{color ? <i style={{ "--c": color } as React.CSSProperties} /> : null}{label}</span><b>{value}</b></div>
      ))}
      {note ? <div className="h" style={{ marginTop: 4 }}>{note}</div> : null}
    </div>
  );
}
