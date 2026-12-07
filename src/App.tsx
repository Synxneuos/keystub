import { useState } from "react";
import Onboarding from "./components/Onboarding";
import Unlock from "./components/Unlock";
import Dashboard from "./components/Dashboard";
import WalletButton from "./components/WalletButton";
import TokenPage from "./components/TokenPage";
import { listVaults, type Network, type SavedVault } from "./lib/storage";
import type { VaultKeys } from "./lib/vault";

export default function App({ network, onNetwork }: { network: Network; onNetwork: (n: Network) => void }) {
  const [vaults, setVaults] = useState(listVaults());
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<{ vault: SavedVault; keys: VaultKeys } | null>(null);
  const [view, setView] = useState<"vault" | "token">(location.hash === "#token" ? "token" : "vault");
  const go = (v: "vault" | "token") => { setView(v); history.replaceState(null, "", v === "token" ? "#token" : location.pathname); };

  const reload = () => setVaults(listVaults());

  return (
    <div className="app">
      <header className="topbar">
        <a className="wordmark" href="/" aria-label="Keystub home">
          <span className="wm-ticket" aria-hidden>
            <i /><i /><i />
          </span>
          Keystub
        </a>
        <nav className="pages" aria-label="Pages">
          <button className={view === "vault" ? "on" : ""} aria-current={view === "vault"} onClick={() => go("vault")}>Vault</button>
          <button className={view === "token" ? "on" : ""} aria-current={view === "token"} onClick={() => go("token")}>Token</button>
        </nav>
        <div className="topbar-right">
          <div className="net" role="group" aria-label="Network">
            {(["mainnet", "devnet"] as Network[]).map((n) => (
              <button key={n} className={network === n ? "on" : ""} aria-pressed={network === n} onClick={() => onNetwork(n)}>
                {n === "mainnet" ? "Mainnet" : "Devnet"}
              </button>
            ))}
          </div>
          <WalletButton />
        </div>
      </header>

      <main>
        {view === "token" ? (
          <TokenPage network={network} />
        ) : open ? (
          <Dashboard
            vault={open.vault}
            keys={open.keys}
            network={network}
            onLock={() => setOpen(null)}
            onRemoved={() => {
              setOpen(null);
              reload();
            }}
          />
        ) : vaults.length === 0 || adding ? (
          <Onboarding
            onCancel={vaults.length ? () => setAdding(false) : undefined}
            onDone={(vault, keys) => {
              reload();
              setAdding(false);
              setOpen({ vault, keys });
            }}
          />
        ) : (
          <Unlock vaults={vaults} onAdd={() => setAdding(true)} onUnlock={(vault, keys) => setOpen({ vault, keys })} />
        )}
      </main>

      <footer className="foot">
        <p>
          Keystub runs on Blueshift's open-source{" "}
          <a href="https://github.com/blueshift-gg/winterwallet" target="_blank" rel="noreferrer">Winterwallet</a> program{" "}
          <code>winter5vMwvf51xrSVPTxbAAD6qiSTmPeRTSizMCQCa</code>. The program is not audited and its owner can upgrade
          it. Your recovery words never leave this browser.
        </p>
      </footer>
    </div>
  );
}
