"use client";
import { useEffect, useState } from "react";
import { INSTALL_WHAT, installCommand, installCommandWindows } from "@/lib/install/command";
import { Card } from "./ui";

/** How often the empty dashboard asks whether the first sync has landed. */
export const FIRST_SYNC_POLL_MS = 30_000;

/**
 * Polls the overview every 30 seconds while `enabled` and reloads the page the moment the first sync
 * has landed. Returns how many polls have run, for the status line.
 */
export function useFirstSyncPoll(enabled = true): number {
  const [polls, setPolls] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    let stop = false;
    const tick = async () => {
      try {
        const r = await fetch("/api/v1/overview?period=90d", { credentials: "same-origin", headers: { accept: "application/json" } });
        if (!r.ok) return;
        const j = (await r.json()) as { hint?: string; totals?: { sessions?: number } };
        if (!stop && (!j.hint || (j.totals?.sessions ?? 0) > 0)) {
          window.location.reload();
        }
      } catch {
        /* offline or signed out: try again next tick */
      } finally {
        if (!stop) setPolls((n) => n + 1);
      }
    };
    const id = window.setInterval(tick, FIRST_SYNC_POLL_MS);
    return () => { stop = true; window.clearInterval(id); };
  }, [enabled]);

  return polls;
}

/** This server's install commands, from the address the browser is on. The server render has no address yet. */
export function useInstallCommands(): { unix: string; windows: string } {
  const [origin, setOrigin] = useState("");
  useEffect(() => setOrigin(window.location.origin), []);
  return { unix: installCommand(origin), windows: installCommandWindows(origin) };
}

/**
 * The first thing a new org sees: nothing has been ingested, so instead of a page of zeros the
 * dashboard shows the one command to run on the laptop that has the sessions. The server
 * never reads a machine on its own; the agent does.
 * While the card is showing it polls the overview every 30 seconds and reloads the page the moment
 * the first sync has landed, so nobody has to refresh.
 */
export function ConnectCard({ orgName }: { orgName: string }) {
  const [copied, setCopied] = useState(false);
  const polls = useFirstSyncPoll();
  const install = useInstallCommands();

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(install.unix);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      /* clipboard blocked: the command is selectable text */
    }
  };

  return (
    <Card
      className="mm-connect"
      title="Connect your machine"
      sub={`${orgName} has no sessions yet. The ledger fills in from the Metermark agent running where your AI tools run; the server cannot read a laptop on its own.`}
    >
      <div className="mm-connect-cmd">
        <code>{install.unix}</code>
        <button type="button" className="mm-btn" onClick={copy} aria-live="polite">{copied ? "Copied" : "Copy"}</button>
      </div>
      <p className="small muted">
        One command, no sudo: it {INSTALL_WHAT}. macOS and Linux; on Windows, in PowerShell: <code>{install.windows}</code>.
        Details in the <a href="/docs/self-install">self-install guide</a>;
        rolling this out to a whole company? See the <a href="/docs/mdm">fleet deployment guide</a> for IT teams.
      </p>
      <p className="mm-connect-wait small muted" role="status" aria-live="polite">
        <span className="mm-connect-dot" aria-hidden="true" />
        Waiting for your first sync… this page updates itself when data arrives{polls ? ` (checked ${polls}×)` : ""}.
      </p>
    </Card>
  );
}
