"use client";
/**
 * Keys panels: list, create (plaintext shown once, with copy), revoke. Talk to /api/v1/keys with the cookie session.
 *
 *   <ApiKeysPanel />          API keys (`mm_live_…`): read + upload, acting as the person who minted them
 *   <EnrollmentKeysPanel />   Settings → Machines → Enrollment keys (`mm_enroll_…`): upload + classify only,
 *                             for fleet installs (docs/mdm.md §2); owners and admins manage them
 */
import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { ApiError, ApiKeyCreated, ApiKeySummary, KeyScope } from "@metermark/core/wire";

async function api<T>(input: string, init: RequestInit = {}): Promise<T> {
  const r = await fetch(input, {
    ...init,
    credentials: "same-origin",
    headers: { accept: "application/json", ...(init.body ? { "content-type": "application/json" } : {}), ...(init.headers ?? {}) },
  });
  if (r.status === 204) return undefined as T;
  const body: unknown = await r.json().catch(() => null);
  if (!r.ok) throw new Error((body as ApiError | null)?.message ?? `request failed (${r.status})`);
  return body as T;
}

function fmtDate(iso: string | null): string {
  if (!iso) return "never";
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

interface KeysProps {
  scope: KeyScope;
  /** Whether the viewer may create and revoke (enrollment keys: owners and admins). */
  canManage: boolean;
  placeholder: string;
  createLabel: string;
  emptyLabel: string;
}

function KeysTable({ scope, canManage, placeholder, createLabel, emptyLabel }: KeysProps) {
  const [keys, setKeys] = useState<ApiKeySummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<ApiKeyCreated | null>(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    try {
      setKeys(await api<ApiKeySummary[]>(`/api/v1/keys?scope=${scope}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "could not load keys");
    }
  }, [scope]);
  useEffect(() => { void load(); }, [load]);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    const n = name.trim();
    if (!n || busy) return;
    setBusy(true);
    setCopied(false);
    try {
      setCreated(await api<ApiKeyCreated>("/api/v1/keys", { method: "POST", body: JSON.stringify({ name: n, scope }) }));
      setName("");
      setError(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "could not create the key");
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (k: ApiKeySummary) => {
    const consequence = scope === "ingest" ? "Every machine enrolled with it stops syncing at its next run." : "Anything using it stops working immediately.";
    if (!window.confirm(`Revoke “${k.name}”? ${consequence}`)) return;
    try {
      await api<void>(`/api/v1/keys?id=${encodeURIComponent(k.id)}`, { method: "DELETE" });
      if (created?.id === k.id) setCreated(null);
      setError(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "could not revoke the key");
    }
  };

  const copy = async () => {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.key);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  return (
    <>
      {canManage ? (
        <form className="mm-keyform" onSubmit={create}>
          <input className="mm-input" value={name} onChange={(e) => setName(e.target.value)} placeholder={placeholder} maxLength={80} aria-label="Key name" autoComplete="off" spellCheck={false} />
          <button type="submit" className="mm-btn mm-btn-primary" disabled={busy || !name.trim()}>{busy ? "Creating…" : createLabel}</button>
        </form>
      ) : (
        <p className="muted small">Owners and admins create and revoke enrollment keys.</p>
      )}

      {created ? (
        <div className="mm-keybox" role="status">
          <div className="mm-keybox-head"><b>New key “{created.name}”</b><span className="mm-warn">Copy it now — it will not be shown again.</span></div>
          <div className="mm-keybox-row">
            <code className="mm-mono mm-keybox-key">{created.key}</code>
            <button type="button" className="mm-btn mm-btn-outline" onClick={copy}>{copied ? "Copied" : "Copy"}</button>
            <button type="button" className="mm-btn mm-btn-ghost" onClick={() => setCreated(null)}>Done</button>
          </div>
        </div>
      ) : null}

      {error ? <p className="mm-error" role="alert">{error}</p> : null}

      {keys == null ? (
        <p className="muted small">Loading…</p>
      ) : keys.length === 0 ? (
        <p className="muted small">{emptyLabel}</p>
      ) : (
        <div className="mm-tablewrap">
          <table className="mm-table mm-table-static">
            <thead><tr><th>Name</th><th>Key</th><th>Created by</th><th>Created</th><th>Last used</th><th aria-label="Actions" /></tr></thead>
            <tbody>
              {keys.map((k) => (
                <tr key={k.id}>
                  <td>{k.name}</td>
                  <td className="mm-mono">{k.prefix}…</td>
                  <td>{k.created_by ?? "—"}</td>
                  <td>{fmtDate(k.created_at)}</td>
                  <td>{fmtDate(k.last_used_at)}</td>
                  <td className="num">{canManage ? <button type="button" className="mm-btn mm-btn-outline mm-btn-danger" onClick={() => revoke(k)}>Revoke</button> : null}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

export function ApiKeysPanel() {
  return (
    <section className="mm-card c12" aria-label="API keys">
      <header className="mm-card-head">
        <div>
          <h3>API keys</h3>
          <p>Paste one into <code className="mm-code">metermark setup</code> to connect a computer. They also work for scripts, the read API and MCP. A key acts with the role of the person who created it.</p>
        </div>
        <div className="mm-badges"><span className="mm-badge"><i style={{ background: "var(--mm-green)" }} />sha256 stored · plaintext shown once</span></div>
      </header>
      <KeysTable scope="full" canManage placeholder="Key name, e.g. my laptop" createLabel="Create key" emptyLabel="No active keys." />
    </section>
  );
}

export function EnrollmentKeysPanel({ canManage }: { canManage: boolean }) {
  return (
    <section className="mm-card c12" aria-label="Machines: enrollment keys">
      <header className="mm-card-head">
        <div>
          <h3>Machines</h3>
          <p>
            <b>Enrollment keys</b> let a fleet-installed agent send data and nothing else: they can upload sessions and classify, and cannot read the dashboard, the API or the MCP server.
            Put one in the managed configuration (<code className="mm-code">enrollment_key</code>) your fleet tool deploys, or run <code className="mm-code">metermark setup --api-key mm_enroll_…</code> by hand.
            Revoking a key stops every machine that used it at its next sync. <a href="/docs/mdm">Fleet deployment guide</a>.
          </p>
        </div>
        <div className="mm-badges"><span className="mm-badge"><i style={{ background: "var(--mm-accent)" }} />ingest only · mm_enroll_…</span></div>
      </header>
      <KeysTable scope="ingest" canManage={canManage} placeholder="Key name, e.g. Jamf — engineering" createLabel="Create enrollment key" emptyLabel="No enrollment keys yet." />
    </section>
  );
}
