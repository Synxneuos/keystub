// $TOKEN page. Every burn and every SOL payment to holders is listed, each with its Solana transaction.
// Source 1 (full history): the keeper's public feed (VITE_TOKEN_FEED): index.json, days/<date>.json, w/<n>.json.
// Source 2 (fallback, recent only): the bot's own transactions, found on-chain by their memos.
// The burn counter always comes straight from the token's on-chain supply.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useConnection } from "@solana/wallet-adapter-react";
import { PublicKey, type ParsedTransactionWithMeta } from "@solana/web3.js";
import type { Network } from "../lib/storage";

const MINT = import.meta.env.VITE_TOKEN_MINT as string | undefined;
const BOT = import.meta.env.VITE_TOKEN_BOT as string | undefined;
const FEED = ((import.meta.env.VITE_TOKEN_FEED as string | undefined) || "").replace(/\/+$/, "");
const SYMBOL = (import.meta.env.VITE_TOKEN_SYMBOL as string | undefined) || "STUB";
const INITIAL = Number(import.meta.env.VITE_TOKEN_INITIAL_SUPPLY || 1_000_000_000);
// split of the creator fee: treasury, holders, burn (the feed's own value wins when the feed is set)
const ENV_SPLIT = ((import.meta.env.VITE_TOKEN_SPLIT as string | undefined) || "75,0,25").split(",").map(Number);
const DEC = 1e6; // token decimals 6
const PAGE = 50;

type DaySum = { buys: number; buyLam: string; boughtRaw: string; burns: number; burnedRaw: string; payoutTxs: number; payments: number; paidLam: string };
type Index = {
  updated: number; holderLimit?: number; split?: { treasury: number; holders: number; burn: number }; days: Record<string, DaySum>;
  totals: { holdersLam: string; holderPayments: number; walletsPaid: number; burnedRaw: string; buybackLam: string };
};
type Day = {
  buys: { id: string; t: number; lam: string; raw: string }[];
  burns: { id: string; t: number; raw: string }[];
  payouts: { id: string; t: number; lam: string; items: [string, string][] }[];
};
type WalletRec = { lam: string; n: number; last: [string, number, string][] };
type Row = { id: string; t: number; kind: "buy" | "burn"; raw: number; sol?: number };
type Pay = { id: string; t: number; sol: number; items: [string, number][] };

const cache = new Map<string, ParsedTransactionWithMeta>();
const solscan = (net: Network, kind: "tx" | "account" | "token", id: string) =>
  `https://solscan.io/${kind}/${id}${net === "devnet" ? "?cluster=devnet" : ""}`;
const fmt = (n: number, d = 0) => n.toLocaleString(undefined, { maximumFractionDigits: d });
const when = (t: number) => (t ? new Date(t).toLocaleString() : "Pending");
const lamSol = (l: string | number) => Number(l) / 1e9;
const isTx = (id: string) => !id.startsWith("buy-");
const short = (w: string) => `${w.slice(0, 6)}…${w.slice(-6)}`;

async function getJson<T>(path: string): Promise<T | null> {
  const r = await fetch(`${FEED}/${path}`, { cache: "no-store" });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`feed ${r.status}`);
  return r.json();
}
function hasMemo(tx: ParsedTransactionWithMeta, tag: string) {
  return (tx.meta?.logMessages || []).some((l) => l.includes("Memo") && l.includes(`"${tag}"`));
}

export default function TokenPage({ network }: { network: Network }) {
  const { connection } = useConnection();
  const [supply, setSupply] = useState<number | null>(null);
  const [index, setIndex] = useState<Index | null>(null);
  const [dayKey, setDayKey] = useState("");
  const [day, setDay] = useState<Day | null>(null);
  const [rows, setRows] = useState<Row[]>([]);   // used when there is no feed
  const [pays, setPays] = useState<Pay[]>([]);   // used when there is no feed
  const [tab, setTab] = useState<"burns" | "payouts" | "wallet" | "fees">("burns");
  const [shown, setShown] = useState(PAGE);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(true);
  const [addr, setAddr] = useState("");
  const [lookup, setLookup] = useState<{ addr: string; rec: WalletRec | null } | null>(null);
  const [lookupErr, setLookupErr] = useState("");

  const days = useMemo(() => Object.keys(index?.days || {}).sort().reverse(), [index]);

  // on-chain fallback: the bot's last 40 transactions
  const scanChain = useCallback(async () => {
    const sigs = await connection.getSignaturesForAddress(new PublicKey(BOT!), { limit: 40 });
    const ok = sigs.filter((x) => !x.err).map((x) => x.signature);
    const txs: (ParsedTransactionWithMeta | null)[] = new Array(ok.length).fill(null);
    let next = 0;
    const worker = async () => {
      while (next < ok.length) {
        const i = next++;
        txs[i] = cache.get(ok[i]) ?? (await connection.getParsedTransaction(ok[i], { maxSupportedTransactionVersion: 0 }));
        if (txs[i]) cache.set(ok[i], txs[i]!);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]); // one request per tx: public RPCs refuse batches
    const r: Row[] = [], p: Pay[] = [];
    txs.forEach((tx, i) => {
      if (!tx) return;
      const t = (tx.blockTime || 0) * 1000;
      if (hasMemo(tx, "keystub:burn"))
        for (const ix of tx.transaction.message.instructions) {
          const pi = ix as { parsed?: { type?: string; info?: { mint?: string; tokenAmount?: { amount?: string }; amount?: string } } };
          const info = pi.parsed?.info;
          if ((pi.parsed?.type === "burnChecked" || pi.parsed?.type === "burn") && info && info.mint === MINT)
            r.push({ id: ok[i], t, kind: "burn", raw: Number(info.tokenAmount?.amount ?? info.amount ?? 0) });
        }
      if (hasMemo(tx, "keystub:holders")) {
        const items: [string, number][] = [];
        for (const ix of tx.transaction.message.instructions) {
          const pi = ix as { program?: string; parsed?: { type?: string; info?: { source?: string; destination?: string; lamports?: number } } };
          const info = pi.parsed?.info;
          if (pi.program === "system" && pi.parsed?.type === "transfer" && info && info.source === BOT)
            items.push([info.destination || "", info.lamports || 0]);
        }
        if (items.length) p.push({ id: ok[i], t, sol: lamSol(items.reduce((a, [, l]) => a + l, 0)), items });
      }
    });
    setRows(r); setPays(p);
  }, [connection]);

  const load = useCallback(async () => {
    if (!MINT || !BOT) { setLoading(false); return; }
    // supply (from the chain) and activity (from the feed) load independently: one failing doesn't hide the other
    const [sup, act] = await Promise.allSettled([
      connection.getTokenSupply(new PublicKey(MINT)).then((s) => setSupply(Number(s.value.uiAmountString))),
      FEED ? getJson<Index>("index.json").then(setIndex) : scanChain(),
    ]);
    const bad = [sup, act].find((x) => x.status === "rejected") as PromiseRejectedResult | undefined;
    const m = bad ? String((bad.reason as Error)?.message || bad.reason) : "";
    setErr(!m ? "" : /403|forbidden/i.test(m) ? "The Solana RPC refused this browser. Set VITE_RPC_MAINNET to your own RPC." : m.slice(0, 200));
    setLoading(false);
  }, [connection, scanChain]);

  useEffect(() => {
    load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, [load]);

  // newest day by default; the open day reloads whenever the index changes
  useEffect(() => { if (days.length && !days.includes(dayKey)) setDayKey(days[0]); }, [days, dayKey]);
  useEffect(() => {
    if (!FEED || !dayKey) return;
    let live = true;
    getJson<Day>(`days/${dayKey}.json`).then((d) => { if (live) setDay(d); }).catch((e) => live && setErr((e as Error).message));
    return () => { live = false; };
  }, [dayKey, index]);
  useEffect(() => setShown(PAGE), [dayKey, tab]);

  const checkWallet = async (e: React.FormEvent) => {
    e.preventDefault(); setLookupErr(""); setLookup(null);
    let w: string;
    try { w = new PublicKey(addr.trim()).toBase58(); } catch { setLookupErr("That isn't a Solana wallet address."); return; }
    try {
      const shard = await getJson<Record<string, WalletRec>>(`w/${w.charCodeAt(0)}.json`);
      setLookup({ addr: w, rec: shard?.[w] || null });
    } catch (x) { setLookupErr("Couldn't read payouts right now: " + (x as Error).message); }
  };

  if (!MINT || !BOT)
    return (
      <section className="onboard">
        <div className="paper-card narrow">
          <h2>${SYMBOL} isn't live yet</h2>
          <p>Burns and holder payouts will show here from the first trade.</p>
        </div>
      </section>
    );

  const burned = supply == null ? null : Math.max(0, INITIAL - supply);
  const limit = index?.holderLimit || 5000;
  const split = index?.split || { treasury: ENV_SPLIT[0] || 0, holders: ENV_SPLIT[1] || 0, burn: ENV_SPLIT[2] || 0 };
  const splitTotal = split.treasury + split.holders + split.burn || 1;
  const pct = (n: number) => `${fmt((n / splitTotal) * 100, 1)}%`;
  const paysHolders = split.holders > 0;

  // what the two lists show: from the feed (selected day, complete) or from the chain (recent only)
  const burnRows: Row[] = FEED
    ? [
        ...(day?.buys || []).map((x) => ({ id: x.id, t: x.t, kind: "buy" as const, raw: Number(x.raw), sol: lamSol(x.lam) })),
        ...(day?.burns || []).map((x) => ({ id: x.id, t: x.t, kind: "burn" as const, raw: Number(x.raw) })),
      ].sort((a, b) => b.t - a.t)
    : rows;
  const payRows: Pay[] = FEED
    ? (day?.payouts || []).map((p) => ({ id: p.id, t: p.t, sol: lamSol(p.lam), items: p.items.map(([w, l]) => [w, Number(l)] as [string, number]) })).sort((a, b) => b.t - a.t)
    : pays;
  const sum = dayKey ? index?.days[dayKey] : undefined;

  const dayPicker = FEED && days.length > 0 && (
    <label className="field">
      <span>Day (UTC)</span>
      <select value={dayKey} onChange={(e) => setDayKey(e.target.value)}>
        {days.map((d) => <option key={d} value={d}>{d}</option>)}
      </select>
    </label>
  );

  return (
    <div className="desk">
      <div className="desk-ticket">
        <article className="ticket" aria-label="Burn counter">
          <div className="ticket-stub">
            <span className="stub-label">Burned</span>
            <span className="stub-no">{burned == null ? "··" : ((burned / INITIAL) * 100).toFixed(2) + "%"}</span>
            <span className="stub-sub">of supply</span>
            <span className="foil foil-v" aria-hidden />
          </div>
          <div className="ticket-face">
            <header className="ticket-head">
              <h2>${SYMBOL} burn counter</h2>
              <span className="stamp stamp-active">On-chain</span>
            </header>
            <div className="balance">
              <span className="balance-num">{burned == null ? "…" : fmt(burned)}</span>
              <span className="balance-unit">{SYMBOL}</span>
            </div>
            <p className="balance-note">
              Gone for good: bought back with SOL from fees, then burned. Supply now {supply == null ? "…" : fmt(supply)} of {fmt(INITIAL)}.
            </p>
            {index && (
              <table className="holdings totals">
                <tbody>
                  {paysHolders && <tr><td>SOL sent to holders</td><td className="num">{fmt(lamSol(index.totals.holdersLam), 6)} SOL</td></tr>}
                  {paysHolders && <tr><td>Payments made</td><td className="num">{fmt(index.totals.holderPayments)} to {fmt(index.totals.walletsPaid)} wallets</td></tr>}
                  <tr><td>SOL spent on buybacks</td><td className="num">{fmt(lamSol(index.totals.buybackLam), 6)} SOL</td></tr>
                </tbody>
              </table>
            )}
            <div className="addr">
              <span className="addr-label">Token mint</span>
              <code className="addr-value">{MINT}</code>
              <a className="btn-ghost" href={solscan(network, "token", MINT)} target="_blank" rel="noreferrer">Check supply on Solscan</a>
            </div>
            <div className="addr">
              <span className="addr-label">Fee bot (coin creator: collects the creator fee, buys back and burns{paysHolders ? ", pays holders" : ""})</span>
              <code className="addr-value">{BOT}</code>
              <a className="btn-ghost" href={solscan(network, "account", BOT)} target="_blank" rel="noreferrer">See every bot transaction</a>
            </div>
            <div className="foil foil-h" aria-hidden />
          </div>
        </article>
        {err && <p className="error on-booth">Couldn't read the activity: {err}</p>}
      </div>

      <section className="booth" aria-label="Token activity">
        <nav className="windows" aria-label="Sections">
          {([["burns", "Burns"], ...(paysHolders ? [["payouts", "Holder payouts"]] : []), ...(paysHolders && FEED ? [["wallet", "Your payouts"]] : []), ["fees", "Where fees go"]] as [typeof tab, string][]).map(([id, label]) => (
            <button key={id} className={tab === id ? "on" : ""} aria-current={tab === id} onClick={() => setTab(id)}>{label}</button>
          ))}
        </nav>
        <div className="panel">
          {tab === "burns" && (
            <>
              <h3>Every buyback and burn</h3>
              {dayPicker}
              {sum && <p className="muted">{dayKey}: bought back {fmt(Number(sum.boughtRaw) / DEC, 2)} {SYMBOL} for {fmt(lamSol(sum.buyLam), 6)} SOL, burned {fmt(Number(sum.burnedRaw) / DEC, 2)} {SYMBOL} in {sum.burns} burn{sum.burns === 1 ? "" : "s"}.</p>}
              {loading ? <p>Reading the activity…</p> : !burnRows.length ? <p>{err ? "Couldn't load burns right now." : "No burns yet. The first one comes with the first fees."}</p> : (
                <>
                  <ul className="stubs">
                    {burnRows.slice(0, shown).map((x) => (
                      <li key={x.kind + x.id}>
                        <span>{when(x.t)}</span>
                        <strong>{x.kind === "burn" ? `Burned ${fmt(x.raw / DEC, 2)} ${SYMBOL}` : `Bought back ${fmt(x.raw / DEC, 2)} ${SYMBOL} for ${fmt(x.sol || 0, 6)} SOL`}</strong>
                        {isTx(x.id) ? <a href={solscan(network, "tx", x.id)} target="_blank" rel="noreferrer">View transaction</a> : <span className="muted">See bot history</span>}
                      </li>
                    ))}
                  </ul>
                  {burnRows.length > shown && <button className="btn-ghost" onClick={() => setShown(shown + PAGE)}>Show {Math.min(PAGE, burnRows.length - shown)} more</button>}
                  {!FEED && <p className="muted">Showing burns among the bot's last 40 transactions.</p>}
                </>
              )}
            </>
          )}
          {tab === "payouts" && paysHolders && (
            <>
              <h3>Every SOL payment to holders</h3>
              <p className="muted">The top {fmt(limit)} holders get SOL straight to their wallet, by how many tokens they hold. Nothing to claim, nothing to connect.</p>
              {dayPicker}
              {sum && <p className="muted">{dayKey}: {fmt(lamSol(sum.paidLam), 6)} SOL in {fmt(sum.payments)} payments ({sum.payoutTxs} transaction{sum.payoutTxs === 1 ? "" : "s"}).</p>}
              {loading ? <p>Reading the activity…</p> : !payRows.length ? <p>{err ? "Couldn't load payouts right now." : "No payouts yet."}</p> : (
                <>
                  <ul className="stubs payouts">
                    {payRows.slice(0, shown).map((x) => (
                      <li key={x.id}>
                        <span>{when(x.t)}</span>
                        <details>
                          <summary><strong>{fmt(x.sol, 6)} SOL to {x.items.length} wallet{x.items.length > 1 ? "s" : ""}</strong></summary>
                          <table className="holdings">
                            <tbody>
                              {x.items.map(([w, l]) => (
                                <tr key={w}>
                                  <td><a href={solscan(network, "account", w)} target="_blank" rel="noreferrer" title={w}>{short(w)}</a></td>
                                  <td className="num">{fmt(lamSol(l), 9)} SOL</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </details>
                        <a href={solscan(network, "tx", x.id)} target="_blank" rel="noreferrer">View transaction</a>
                      </li>
                    ))}
                  </ul>
                  {payRows.length > shown && <button className="btn-ghost" onClick={() => setShown(shown + PAGE)}>Show {Math.min(PAGE, payRows.length - shown)} more</button>}
                  {!FEED && <p className="muted">Showing payouts among the bot's last 40 transactions.</p>}
                </>
              )}
            </>
          )}
          {tab === "wallet" && paysHolders && FEED && (
            <>
              <h3>Check what a wallet received</h3>
              <form onSubmit={checkWallet}>
                <label className="field"><span>Wallet address</span>
                  <input spellCheck={false} placeholder="Your Solana wallet address" value={addr} onChange={(e) => setAddr(e.target.value)} /></label>
                <button className="btn-ghost" type="submit">Check payouts</button>
              </form>
              {lookupErr && <p className="error on-booth">{lookupErr}</p>}
              {lookup && !lookup.rec && <p>No payouts to this wallet yet. Only the top {fmt(limit)} holders are paid, and a share smaller than 0.0001 SOL waits until it grows.</p>}
              {lookup?.rec && (
                <>
                  <p><strong>{fmt(lamSol(lookup.rec.lam), 9)} SOL</strong> received in {fmt(lookup.rec.n)} payment{lookup.rec.n === 1 ? "" : "s"}.</p>
                  <ul className="stubs">
                    {lookup.rec.last.map(([sig, t, l]) => (
                      <li key={sig}>
                        <span>{when(t)}</span>
                        <strong>{fmt(lamSol(l), 9)} SOL</strong>
                        <a href={solscan(network, "tx", sig)} target="_blank" rel="noreferrer">View transaction</a>
                      </li>
                    ))}
                  </ul>
                  {lookup.rec.n > lookup.rec.last.length && <p className="muted">Showing the latest {lookup.rec.last.length}. All of them are in the Holder payouts tab, day by day.</p>}
                </>
              )}
            </>
          )}
          {tab === "fees" && (
            <>
              <h3>pump.fun sets the fees; ours is the creator fee</h3>
              <table className="holdings">
                <thead><tr><th>Where the coin trades</th><th className="num">Creator fee (ours, in SOL)</th></tr></thead>
                <tbody>
                  <tr><td>pump.fun bonding curve</td><td className="num">0.30%</td></tr>
                  <tr><td>PumpSwap pool, after graduation</td><td className="num">0.95% to 0.05%</td></tr>
                </tbody>
              </table>
              <p className="muted">
                On the curve a trade costs 1.25% in all: 0.95% to pump.fun and 0.30% to the creator. In the pool the creator fee
                falls as the market cap grows. The fee bot created ${SYMBOL},
                so pump.fun pays the creator fee to it. Every few minutes it collects that fee and splits it:
              </p>
              <table className="holdings">
                <thead><tr><th>Creator fee goes to</th><th className="num">Share</th></tr></thead>
                <tbody>
                  <tr><td>Keystub treasury</td><td className="num">{pct(split.treasury)}</td></tr>
                  {paysHolders && <tr><td>Top {fmt(limit)} holders, paid in SOL</td><td className="num">{pct(split.holders)}</td></tr>}
                  <tr><td>Buyback and burn</td><td className="num">{pct(split.burn)}</td></tr>
                </tbody>
              </table>
            </>
          )}
        </div>
        <p className="network-note">
          Network: {network === "mainnet" ? "Solana mainnet" : "Solana devnet (test)"} · updates every minute
        </p>
      </section>
    </div>
  );
}
