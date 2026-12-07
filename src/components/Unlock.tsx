import { useState } from "react";
import { decryptWords, type SavedVault } from "../lib/storage";
import { VaultKeys } from "../lib/vault";

export default function Unlock({
  vaults,
  onUnlock,
  onAdd,
}: {
  vaults: SavedVault[];
  onUnlock: (v: SavedVault, keys: VaultKeys) => void;
  onAdd: () => void;
}) {
  const [sel, setSel] = useState(vaults[0]?.id ?? "");
  const [pw, setPw] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const v = vaults.find((x) => x.id === sel)!;

  const go = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      const words = await decryptWords(v.enc, pw);
      onUnlock(v, new VaultKeys(words));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="onboard">
      <form className="paper-card narrow" onSubmit={go}>
        <h2>Unlock your vault</h2>
        {vaults.length > 1 && (
          <label className="field"><span>Vault</span>
            <select value={sel} onChange={(e) => setSel(e.target.value)}>
              {vaults.map((x) => <option key={x.id} value={x.id}>{x.name} ({x.pda.slice(0, 6)}…)</option>)}
            </select>
          </label>
        )}
        {vaults.length === 1 && <p><strong>{v.name}</strong><br /><code className="mono-sm">{v.pda}</code></p>}
        <label className="field"><span>Password</span>
          <input type="password" autoFocus autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} /></label>
        {err && <p className="error">{err}</p>}
        <div className="row">
          <button type="button" className="btn-ghost dark" onClick={onAdd}>Add another vault</button>
          <button className="btn-ink" disabled={busy || !pw}>{busy ? "Unlocking…" : "Unlock"}</button>
        </div>
      </form>
    </section>
  );
}
