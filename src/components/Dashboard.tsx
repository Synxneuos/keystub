import { useCallback, useEffect, useRef, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey, type ConfirmedSignatureInfo } from "@solana/web3.js";
import Ticket, { type VaultStatus } from "./Ticket";
import {
  VaultKeys,
  activateVault,
  depositSol,
  depositToken,
  ensureRecipientAta,
  fmtSol,
  innerClose,
  innerSendToken,
  innerWithdrawSol,
  punchPattern,
  readState,
  readTokens,
  rentForVault,
  sendPending,
  signAdvance,
  solToLamports,
  toBaseUnits,
  type OnchainState,
  type PendingAdvance,
  type TokenHolding,
  type WalletSigner,
} from "../lib/vault";
import { equalBytes } from "../lib/wots";
import {
  decryptWords,
  getHint,
  getLastPunch,
  getPending,
  removeVault,
  setHint,
  setLastPunch,
  setPending,
  type Network,
  type SavedVault,
} from "../lib/storage";

type Tab = "receive" | "send" | "holdings" | "stubs" | "settings";
const TABS: [Tab, string][] = [
  ["receive", "Deposit"],
  ["send", "Send"],
  ["holdings", "Tokens"],
  ["stubs", "History"],
  ["settings", "Settings"],
];

const explorer = (net: Network, kind: "tx" | "account", id: string) =>
  `https://solscan.io/${kind}/${id}${net === "devnet" ? "?cluster=devnet" : ""}`;

const errText = (e: unknown) => {
  const m = (e as Error)?.message ?? String(e);
  if (/User rejected|rejected the request/i.test(m)) return "You declined the request in your wallet.";
  if (/403|Access forbidden/i.test(m))
    return "The Solana RPC refused this browser. The site needs its own RPC URL (set VITE_RPC_MAINNET).";
  if (/429|Too many requests/i.test(m)) return "The Solana RPC is rate-limiting us. Wait a moment and try again.";
  if (/insufficient lamports|Attempt to debit an account but found no record/i.test(m))
    return "Your fee wallet doesn't have enough SOL for this.";
  if (/InsufficientFunds|custom program error: 0x1\b/i.test(m)) return "Not enough balance in the vault for this.";
  if (/insufficient funds for rent/i.test(m))
    return "The receiving address is empty and needs at least 0.00089 SOL to exist. Send more.";
  return m.length > 220 ? m.slice(0, 220) + "…" : m;
};

export default function Dashboard({
  vault,
  keys,
  network,
  onLock,
  onRemoved,
}: {
  vault: SavedVault;
  keys: VaultKeys;
  network: Network;
  onLock: () => void;
  onRemoved: () => void;
}) {
  const { connection } = useConnection();
  const wallet = useWallet();
  const [tab, setTab] = useState<Tab>("receive");
  const [state, setState] = useState<OnchainState | null>(null);
  const [position, setPosition] = useState<number | null>(null);
  const [scanning, setScanning] = useState<number | null>(null);
  const [tokens, setTokens] = useState<TokenHolding[]>([]);
  const [history, setHistory] = useState<ConfirmedSignatureInfo[]>([]);
  const [rent, setRent] = useState(0);
  const [pending, setPend] = useState<PendingAdvance | null>(getPending(network, vault.id));
  const [punch, setPunch] = useState<number[] | null>(getLastPunch(network, vault.id));
  const [punching, setPunching] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string; link?: string } | null>(null);
  const [loadErr, setLoadErr] = useState("");
  const refreshing = useRef(false);

  const signer: WalletSigner | null =
    wallet.publicKey && wallet.signTransaction
      ? { publicKey: wallet.publicKey, signTransaction: wallet.signTransaction }
      : null;

  const savePending = (p: PendingAdvance | null) => {
    setPending(network, vault.id, p);
    setPend(p);
  };

  const refresh = useCallback(async () => {
    if (refreshing.current) return;
    refreshing.current = true;
    try {
      setLoadErr("");
      const [s, r] = await Promise.all([readState(connection, keys.pda), rentForVault(connection)]);
      setRent(r);
      setState(s);
      if (s.kind === "active") {
        const p = await keys.findPosition(s.root, getHint(network, vault.id), setScanning);
        setScanning(null);
        setHint(network, vault.id, p);
        setPosition(p);
        const pend = getPending(network, vault.id);
        if (pend && p > pend.position) {
          // The pending send landed (maybe from another tab or a resend).
          setPending(network, vault.id, null);
          setPend(null);
        }
      } else {
        setPosition(null);
      }
      const [t, h] = await Promise.all([
        readTokens(connection, keys.pda),
        connection.getSignaturesForAddress(keys.pda, { limit: 20 }, "confirmed"),
      ]);
      setTokens(t);
      setHistory(h);
    } catch (e) {
      setLoadErr(errText(e));
    } finally {
      refreshing.current = false;
    }
  }, [connection, keys, network, vault.id]);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 30000);
    return () => clearInterval(t);
  }, [refresh]);

  const status: VaultStatus =
    !state ? "loading" : state.kind === "active" ? (position == null ? "loading" : "active") : state.usedBefore ? "closed" : "new";
  const lamports = state?.lamports ?? 0;

  const run = async (label: string, fn: () => Promise<string | null | void>, okText: string) => {
    setBusy(label);
    setMsg(null);
    try {
      const sig = await fn();
      setMsg({ kind: "ok", text: okText, link: sig ? explorer(network, "tx", sig) : undefined });
      setBusy(null);
      refresh(); // in the background: every send re-reads the vault from the chain itself before signing
      return true;
    } catch (e) {
      setMsg({ kind: "err", text: errText(e) });
      return false;
    } finally {
      setBusy(null);
    }
  };

  /** Sign with the next one-time key and send. The signed instruction is saved
   * before anything leaves this page, so a retry re-sends the same message. */
  const spend = async (label: string, inner: Parameters<typeof signAdvance>[3]) => {
    if (!signer) throw new Error("Connect a fee wallet first.");
    if (getPending(network, vault.id)) throw new Error("Finish or cancel the waiting send first.");
    // never sign from what the screen last showed: read the vault's current key from the chain right now
    const live = await readState(connection, keys.pda);
    if (live.kind !== "active") throw new Error("Vault isn't active.");
    const pos = await keys.findPosition(live.root, position ?? getHint(network, vault.id));
    setHint(network, vault.id, pos);
    const p = await signAdvance(keys, pos, live.root, inner, label);
    savePending(p);
    const pattern = punchPattern(p);
    setPunch(pattern);
    setPunching(true);
    setTimeout(() => setPunching(false), 1600);
    return deliver(p);
  };

  const deliver = async (p: PendingAdvance) => {
    if (!signer) throw new Error("Connect a fee wallet first.");
    const sig = await sendPending(connection, signer, p, (s) => {
      const upd = { ...p, sentSignatures: [...p.sentSignatures, s] };
      savePending(upd);
    });
    setLastPunch(network, vault.id, punchPattern(p));
    setHint(network, vault.id, p.position + 1);
    savePending(null);
    return sig;
  };

  return (
    <div className="desk">
      <div className="desk-ticket">
        <Ticket
          name={vault.name}
          pda={keys.pda.toBase58()}
          status={status}
          lamports={lamports}
          rent={rent}
          position={position}
          tokenCount={tokens.filter((t) => t.amount > 0n).length}
          punch={punch}
          punching={punching}
          scanning={scanning}
        />
        {loadErr && <p className="error on-booth">Couldn't read the vault: {loadErr} <button className="link" onClick={refresh}>Try again</button></p>}
      </div>

      <section className="booth" aria-label="Vault actions">
        {pending && (
          <PendingCard
            pending={pending}
            busy={!!busy}
            onResend={() => run("resend", () => deliver(pending), `${pending.label}: done.`)}
            onCancel={() => {
              savePending(null);
              setMsg({ kind: "ok", text: "Cancelled. Your next send will sign with the same key number again." });
            }}
          />
        )}

        {status === "new" && (
          <Activate
            rent={rent}
            preFunded={lamports}
            busy={busy === "activate"}
            signer={signer}
            onActivate={() =>
              run("activate", async () => {
                const sig = await activateVault(connection, keys, signer!);
                setHint(network, vault.id, 1);
                return sig;
              }, "Vault activated. You can deposit now.")
            }
          />
        )}

        {status === "closed" && (
          <div className="panel">
            <h3>This vault is closed</h3>
            <p>Its one-time keys were already used, so these words can't open a new vault. Create a new vault with new words.</p>
          </div>
        )}

        {status === "loading" && (
          <div className="panel">
            <h3>Reading your vault</h3>
            <p>{loadErr ? "Can't reach Solana right now. Deposits and sends unlock once the vault is read." : "Checking the vault on Solana and finding your next key…"}</p>
          </div>
        )}

        {status === "active" && (
          <>
            <nav className="windows" aria-label="Sections">
              {TABS.map(([id, label]) => (
                <button key={id} className={tab === id ? "on" : ""} aria-current={tab === id} onClick={() => setTab(id)}>
                  {label}
                </button>
              ))}
            </nav>
            <div className="panel">
              {tab === "receive" && (
                <Receive pda={keys.pda.toBase58()} signer={signer} busy={busy}
                  onSol={(amt) => run("dsol", () => depositSol(connection, signer!, keys, solToLamports(amt)), `Deposited ${amt} SOL.`)}
                  onToken={(mint, amt) => run("dtok", () => depositToken(connection, signer!, keys, mint, amt), `Deposited ${amt} tokens.`)} />
              )}
              {tab === "send" && (
                <Send
                  tokens={tokens}
                  spendable={Math.max(0, lamports - rent)}
                  pda={keys.pda}
                  position={position}
                  signer={signer}
                  busy={busy}
                  locked={!!pending}
                  onSend={async (asset, to, amt) => {
                    const toPk = new PublicKey(to);
                    if (asset === "SOL") {
                      const lam = solToLamports(amt);
                      if (lam > BigInt(Math.max(0, lamports - rent))) throw new Error("That's more than the vault can spend.");
                      const info = await connection.getAccountInfo(toPk);
                      const min = await connection.getMinimumBalanceForRentExemption(0);
                      if (!info && lam < BigInt(min))
                        throw new Error(`That address is empty. Send at least ${fmtSol(min)} SOL so it can exist.`);
                      return run("send", () => spend(`Send ${amt} SOL`, innerWithdrawSol(keys, toPk, lam)), `Sent ${amt} SOL.`);
                    }
                    const t = tokens.find((x) => x.ata === asset)!;
                    const base = toBaseUnits(amt, t.decimals);
                    if (base > t.amount) throw new Error("That's more than the vault holds.");
                    return run("send", async () => {
                      await ensureRecipientAta(connection, signer!, t, toPk);
                      return spend(`Send ${amt} of ${t.mint.slice(0, 4)}…`, innerSendToken(keys, t, toPk, base));
                    }, `Sent ${amt} tokens.`);
                  }}
                />
              )}
              {tab === "holdings" && <Holdings tokens={tokens} network={network} />}
              {tab === "stubs" && <History items={history} network={network} pda={keys.pda.toBase58()} />}
              {tab === "settings" && (
                <Settings
                  vault={vault}
                  tokens={tokens}
                  signer={signer}
                  busy={busy}
                  canClose={status === "active" && !pending}
                  onLock={onLock}
                  onRemove={() => {
                    removeVault(vault.id);
                    onRemoved();
                  }}
                  onClose={() =>
                    run("close", () => spend("Close vault", innerClose(keys, signer!.publicKey)), "Vault closed. All SOL went to your fee wallet.")
                  }
                />
              )}
            </div>
          </>
        )}

        {msg && (
          <p className={msg.kind === "ok" ? "notice" : "error on-booth"} role="status">
            {msg.text} {msg.link && <a href={msg.link} target="_blank" rel="noreferrer">View transaction</a>}
          </p>
        )}
        <p className="network-note">
          Network: {network === "mainnet" ? "Solana mainnet" : "Solana devnet (test SOL only)"} ·{" "}
          <a href={explorer(network, "account", keys.pda.toBase58())} target="_blank" rel="noreferrer">Vault on Solscan</a>
        </p>
      </section>
    </div>
  );
}

function PendingCard(props: { pending: PendingAdvance; busy: boolean; onResend: () => void; onCancel: () => void }) {
  const [confirm, setConfirm] = useState(false);
  return (
    <div className="pending">
      <h3>Waiting: {props.pending.label}</h3>
      <p>
        Key {props.pending.position} already signed this send, but Solana hasn't confirmed it. Send it again; it's
        the exact same signed message, so it's safe to repeat.
      </p>
      <div className="row">
        <button className="btn-paper" disabled={props.busy} onClick={props.onResend}>
          {props.busy ? "Sending…" : "Send again"}
        </button>
        {!confirm ? (
          <button className="btn-ghost" onClick={() => setConfirm(true)}>Cancel this send</button>
        ) : (
          <div className="warn">
            <p>
              Only cancel if it keeps failing. Your next send would be a second signature from key{" "}
              {props.pending.position}. Someone who saw both could try to forge a third before yours confirms. The
              risk is small, but it isn't zero.
            </p>
            <button className="btn-ghost" onClick={props.onCancel}>Cancel anyway</button>
            <button className="btn-ghost" onClick={() => setConfirm(false)}>Keep it</button>
          </div>
        )}
      </div>
    </div>
  );
}

function Activate(props: { rent: number; preFunded: number; busy: boolean; signer: WalletSigner | null; onActivate: () => void }) {
  return (
    <div className="panel">
      <h3>Activate your vault</h3>
      <p>
        Activation puts your vault on Solana and uses key 0. Your fee wallet pays the vault's rent of{" "}
        <strong>{fmtSol(props.rent)} SOL</strong> plus a network fee. You get the rent back if you ever close the vault.
      </p>
      <p className="muted">Deposits stay off until activation is confirmed, so nobody can take over an empty vault address.</p>
      {props.preFunded > 0 && <p className="muted">This address already holds {fmtSol(props.preFunded)} SOL. It stays in the vault.</p>}
      <button className="btn-paper" disabled={!props.signer || props.busy} onClick={props.onActivate}>
        {props.busy ? "Activating…" : props.signer ? "Activate vault" : "Connect a fee wallet to activate"}
      </button>
    </div>
  );
}

function Receive(props: {
  pda: string;
  signer: WalletSigner | null;
  busy: string | null;
  onSol: (amt: string) => Promise<boolean>;
  onToken: (mint: string, amt: string) => Promise<boolean>;
}) {
  const [amt, setAmt] = useState("");
  const [mint, setMint] = useState("");
  const [tamt, setTamt] = useState("");
  const [err, setErr] = useState("");
  const guard = (f: () => Promise<boolean>) => async () => {
    setErr("");
    try {
      await f();
    } catch (e) {
      setErr(errText(e));
    }
  };
  return (
    <div className="stack">
      <div>
        <h3>Receive from anywhere</h3>
        <p>Send SOL or any token to your vault address from any wallet or exchange.</p>
        <code className="addr-box">{props.pda}</code>
      </div>
      <div>
        <h3>Deposit from your fee wallet</h3>
        <label className="field"><span>SOL amount</span>
          <input inputMode="decimal" placeholder="0.5" value={amt} onChange={(e) => setAmt(e.target.value)} /></label>
        <button className="btn-paper" disabled={!props.signer || !!props.busy || !amt}
          onClick={guard(async () => (await props.onSol(amt)) && setAmt("") === undefined)}>
          {props.busy === "dsol" ? "Depositing…" : "Deposit SOL"}
        </button>
      </div>
      <div>
        <label className="field"><span>Token mint address</span>
          <input spellCheck={false} placeholder="EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" value={mint} onChange={(e) => setMint(e.target.value.trim())} /></label>
        <label className="field"><span>Token amount</span>
          <input inputMode="decimal" value={tamt} onChange={(e) => setTamt(e.target.value)} /></label>
        <button className="btn-paper" disabled={!props.signer || !!props.busy || !mint || !tamt}
          onClick={guard(async () => (await props.onToken(mint, tamt)) && setTamt("") === undefined)}>
          {props.busy === "dtok" ? "Depositing…" : "Deposit token"}
        </button>
      </div>
      {!props.signer && <p className="muted">Connect a fee wallet to deposit from it.</p>}
      {err && <p className="error">{err}</p>}
    </div>
  );
}

function Send(props: {
  tokens: TokenHolding[];
  spendable: number;
  pda: PublicKey;
  position: number | null;
  signer: WalletSigner | null;
  busy: string | null;
  locked: boolean;
  onSend: (asset: string, to: string, amt: string) => Promise<boolean | void>;
}) {
  const [asset, setAsset] = useState("SOL");
  const [to, setTo] = useState("");
  const [amt, setAmt] = useState("");
  const [err, setErr] = useState("");
  const [review, setReview] = useState(false);
  const tok = props.tokens.find((t) => t.ata === asset);

  const check = () => {
    setErr("");
    try {
      const pk = new PublicKey(to.trim());
      if (pk.equals(props.pda)) throw new Error("That's the vault itself. Enter a different address.");
      if (asset === "SOL") solToLamports(amt);
      else toBaseUnits(amt, tok!.decimals);
      setReview(true);
    } catch (e) {
      setErr(e instanceof Error && /Invalid public key|Non-base58|length/i.test(e.message) ? "That isn't a valid Solana address." : errText(e));
    }
  };

  const max = () =>
    setAmt(asset === "SOL" ? String(props.spendable / 1e9) : tok ? tok.uiAmount : "");

  const go = async () => {
    setErr("");
    try {
      const ok = await props.onSend(asset, to.trim(), amt.trim());
      if (ok) {
        setAmt("");
        setTo("");
      }
    } catch (e) {
      setErr(errText(e));
    } finally {
      setReview(false);
    }
  };

  return (
    <div className="stack">
      <h3>Send from the vault</h3>
      <label className="field"><span>Asset</span>
        <select value={asset} onChange={(e) => { setAsset(e.target.value); setAmt(""); }}>
          <option value="SOL">SOL ({fmtSol(props.spendable)} spendable)</option>
          {props.tokens.filter((t) => t.amount > 0n).map((t) => (
            <option key={t.ata} value={t.ata}>{t.mint.slice(0, 6)}…{t.mint.slice(-4)} ({t.uiAmount})</option>
          ))}
        </select>
      </label>
      <label className="field"><span>To address</span>
        <input spellCheck={false} value={to} onChange={(e) => { setTo(e.target.value); setReview(false); }} /></label>
      <label className="field"><span>Amount</span>
        <span className="with-btn">
          <input inputMode="decimal" value={amt} onChange={(e) => { setAmt(e.target.value); setReview(false); }} />
          <button type="button" className="btn-ghost small" onClick={max}>Max</button>
        </span>
      </label>
      {!review ? (
        <button className="btn-paper" disabled={!props.signer || props.locked || !to || !amt || !!props.busy} onClick={check}>
          {props.signer ? "Review send" : "Connect a fee wallet to send"}
        </button>
      ) : (
        <div className="review">
          <p>
            Send <strong>{amt} {asset === "SOL" ? "SOL" : "tokens"}</strong> to
          </p>
          <code className="addr-box">{to.trim()}</code>
          <p className="muted">
            This tears off key {props.position}. Once signed, only this exact send can use it. Your fee wallet pays the
            network fee.
          </p>
          <div className="row">
            <button className="btn-paper" disabled={!!props.busy} onClick={go}>{props.busy === "send" ? "Punching…" : "Sign and send"}</button>
            <button className="btn-ghost" onClick={() => setReview(false)}>Edit</button>
          </div>
        </div>
      )}
      {props.locked && <p className="muted">A send is waiting above. Finish it first.</p>}
      {err && <p className="error">{err}</p>}
    </div>
  );
}

function Holdings({ tokens, network }: { tokens: TokenHolding[]; network: Network }) {
  if (!tokens.length) return <p>No tokens yet. Deposit a token and it shows up here.</p>;
  return (
    <table className="holdings">
      <thead><tr><th>Token mint</th><th className="num">Amount</th></tr></thead>
      <tbody>
        {tokens.map((t) => (
          <tr key={t.ata}>
            <td><a href={explorer(network, "account", t.mint)} target="_blank" rel="noreferrer"><code>{t.mint}</code></a></td>
            <td className="num">{t.uiAmount}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function History({ items, network, pda }: { items: ConfirmedSignatureInfo[]; network: Network; pda: string }) {
  if (!items.length) return <p>No transactions yet.</p>;
  return (
    <>
      <ul className="stubs">
        {items.map((s) => (
          <li key={s.signature} className={s.err ? "failed" : ""}>
            <span>{s.blockTime ? new Date(s.blockTime * 1000).toLocaleString() : "Pending"}</span>
            <a href={explorer(network, "tx", s.signature)} target="_blank" rel="noreferrer">
              <code>{s.signature.slice(0, 20)}…</code>
            </a>
            <span>{s.err ? "Failed" : "Confirmed"}</span>
          </li>
        ))}
      </ul>
      <p className="muted"><a href={explorer(network, "account", pda)} target="_blank" rel="noreferrer">Full history on Solscan</a></p>
    </>
  );
}

function Settings(props: {
  vault: SavedVault;
  tokens: TokenHolding[];
  signer: WalletSigner | null;
  busy: string | null;
  canClose: boolean;
  onLock: () => void;
  onRemove: () => void;
  onClose: () => void;
}) {
  const [pw, setPw] = useState("");
  const [words, setWords] = useState("");
  const [err, setErr] = useState("");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const hasTokens = props.tokens.length > 0;
  return (
    <div className="stack">
      <div>
        <h3>Recovery words</h3>
        {!words ? (
          <>
            <label className="field"><span>Password</span>
              <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} /></label>
            <button className="btn-ghost" disabled={!pw} onClick={async () => {
              setErr("");
              try { setWords(await decryptWords(props.vault.enc, pw)); } catch (e) { setErr((e as Error).message); }
              setPw("");
            }}>Show words</button>
          </>
        ) : (
          <>
            <ol className="words small">{words.split(" ").map((w, i) => <li key={i}><span>{i + 1}</span>{w}</li>)}</ol>
            <button className="btn-ghost" onClick={() => setWords("")}>Hide words</button>
          </>
        )}
        {err && <p className="error">{err}</p>}
      </div>
      <div>
        <h3>This device</h3>
        <div className="row">
          <button className="btn-ghost" onClick={props.onLock}>Lock now</button>
          {!confirmRemove ? (
            <button className="btn-ghost" onClick={() => setConfirmRemove(true)}>Remove from this browser</button>
          ) : (
            <span className="warn">
              Only your paper words can bring it back. Funds stay in the vault.{" "}
              <button className="btn-ghost" onClick={props.onRemove}>Remove</button>
            </span>
          )}
        </div>
      </div>
      <div>
        <h3>Close the vault</h3>
        <p className="muted">
          Sends all SOL, including the rent, to your fee wallet and closes the vault forever. Empty and remove its token
          accounts first; tokens left behind would be stuck.
        </p>
        {hasTokens ? (
          <p className="muted">This vault still has token accounts, so it can't be closed here.</p>
        ) : !confirmClose ? (
          <button className="btn-ghost" disabled={!props.canClose || !props.signer} onClick={() => setConfirmClose(true)}>Close vault</button>
        ) : (
          <span className="warn">
            All SOL goes to <code>{props.signer?.publicKey.toBase58()}</code> (your connected fee wallet).{" "}
            <button className="btn-ghost" disabled={!!props.busy} onClick={props.onClose}>Close it</button>
          </span>
        )}
      </div>
    </div>
  );
}

export { equalBytes };
