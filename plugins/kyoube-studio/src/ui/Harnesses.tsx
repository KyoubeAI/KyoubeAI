import { useCallback, useEffect, useState } from "react";
import { usePluginAction } from "@paperclipai/plugin-sdk/ui";
import type { HarnessRow, UpdatePolicy } from "@kyoube/plugin-kit/harnesses";
import { ensureStyles } from "./styles.js";

function note(row: HarnessRow) {
  if (row.policy === null) return row.path ? "Managed separately" : "Not installed";
  if (row.report?.result === "failed") return "Check failed · retry pending";
  if (row.report?.result === "waiting") return "Waiting for idle agents";
  if (row.policy === "core") return row.independent ? "Returning to core" : "Updates with KyoubeAI";
  if (!row.report) return "First check pending";
  return (row.report.result === "updated" ? "Updated " : "Checked ") + new Date(row.report.at).toLocaleString();
}

interface PanelProps {
  rows: HarnessRow[];
  busy: boolean;
  change: (name: string, policy: UpdatePolicy) => void;
}

export function HarnessList({ rows, busy, change }: PanelProps) {
  return <div className="ks-harness-list">
    {rows.map(row => <section key={row.name} className="ks-harness-row" aria-label={row.label}>
      <div>
        <strong>{row.label}</strong>
        <small>{row.path ? row.independent ? "Independent release" : row.policy ? "Core image" : "Local installation" : "Unavailable"}</small>
      </div>
      <div>
        <code>{row.version ?? (row.path ? "Version unavailable" : "—")}</code>
        {row.path && <small>{row.path}</small>}
      </div>
      <div>
        {row.policy && <select aria-label={row.label + " update policy"} value={row.policy} disabled={busy}
          onChange={event => change(row.name, event.target.value as UpdatePolicy)}>
          <option value="core">Follow core</option>
          <option value="automatic">Automatic · stable</option>
        </select>}
        <small role="status" data-error={row.report?.result === "failed"}>{note(row)}</small>
      </div>
    </section>)}
  </div>;
}

export function HarnessSettingsPage() {
  ensureStyles();
  const status = usePluginAction("harnesses.status");
  const save = usePluginAction("harnesses.policy");
  const [rows, setRows] = useState<HarnessRow[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const load = useCallback(async () => {
    setBusy(true);
    setError("");
    setNotice("");
    try { setRows(await status({}) as HarnessRow[]); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not load harnesses."); }
    finally { setBusy(false); }
  }, [status]);
  useEffect(() => { void load(); }, [load]);

  async function change(name: string, policy: UpdatePolicy) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await save({ name, policy });
      setRows(old => old.map(row => row.name === name ? { ...row, policy, report: null } : row));
      setNotice("Policy saved. Refresh to see the active version after the next check.");
    } catch (e) { setError(e instanceof Error ? e.message : "Could not save the policy."); }
    finally { setBusy(false); }
  }

  return <div className="ks-harness" data-kyoube-studio="harnesses" data-kyoube-page="harnesses">
    <header className="ks-ws-head">
      <button className="ks-btn ks-btn-lg" type="button" onClick={load} disabled={busy}>{busy ? "Working…" : "Refresh"}</button>
      <h1>Harnesses</h1>
      <p>Active local CLI versions across this instance. Remote runners and custom agent commands can differ.</p>
    </header>
    <p>Follow core uses the version shipped with KyoubeAI. Automatic checks npm daily for a newer stable release and switches when agents are idle. Changes save immediately.</p>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {rows.length > 0 && <HarnessList rows={rows} busy={busy} change={change} />}
  </div>;
}
