import { useEffect, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletReadyState } from "@solana/wallet-adapter-base";
import { fmtSol } from "../lib/vault";

const short = (s: string) => `${s.slice(0, 4)}…${s.slice(-4)}`;

export default function WalletButton() {
  const { wallets, wallet, publicKey, select, connect, disconnect, connecting } = useWallet();
  const { connection } = useConnection();
  const [open, setOpen] = useState(false);
  const [bal, setBal] = useState<number | null>(null);

  useEffect(() => {
    if (!publicKey) return setBal(null);
    let live = true;
    const load = () => connection.getBalance(publicKey).then((b) => live && setBal(b)).catch(() => {});
    load();
    const t = setInterval(load, 20000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [publicKey, connection]);

  useEffect(() => {
    if (wallet && !publicKey && !connecting) connect().catch(() => {});
  }, [wallet, publicKey, connecting, connect]);

  const available = wallets.filter(
    (w) => w.readyState === WalletReadyState.Installed || w.readyState === WalletReadyState.Loadable,
  );

  if (publicKey)
    return (
      <div className="wallet-chip">
        <span title={publicKey.toBase58()}>
          Fee wallet {short(publicKey.toBase58())}
          {bal != null && <em> · {fmtSol(bal)} SOL</em>}
        </span>
        <button className="btn-ghost small" onClick={() => disconnect()}>Disconnect</button>
      </div>
    );

  return (
    <>
      <button className="btn-booth" onClick={() => setOpen(true)} disabled={connecting}>
        {connecting ? "Connecting…" : "Connect fee wallet"}
      </button>
      {open && (
        <div className="modal-back" onClick={() => setOpen(false)}>
          <div className="modal" role="dialog" aria-label="Choose a wallet" onClick={(e) => e.stopPropagation()}>
            <h3>Connect a fee wallet</h3>
            <p>
              Your normal Solana wallet only pays network fees and sends deposits. It never controls the vault.
            </p>
            {available.length ? (
              <ul className="wallet-list">
                {available.map((w) => (
                  <li key={w.adapter.name}>
                    <button
                      onClick={() => {
                        select(w.adapter.name);
                        setOpen(false);
                      }}
                    >
                      <img src={w.adapter.icon} alt="" width={24} height={24} />
                      {w.adapter.name}
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">No Solana wallet found in this browser. Install Phantom, Solflare or Backpack, then reload.</p>
            )}
            <button className="btn-ghost" onClick={() => setOpen(false)}>Close</button>
          </div>
        </div>
      )}
    </>
  );
}
