// Keeper: collects the coin's pump.fun creator fee (SOL, curve and PumpSwap) and splits it by SPLIT
// (default treasury 75%, buyback & burn 25%, holders 0%).
//   npm run keeper            one run
//   npm run keeper:loop       a run every 300 s
//
// Money safety:
//  - Every payment goes into data/ledger.json (a journal) BEFORE it is sent. A batch is signed, its signature saved, then
//    sent. Next run a saved batch is checked on-chain: landed -> done, failed/expired -> sent again. A crash never pays twice.
//  - A fee claim is saved with its signature before sending; the amount split is read from the landed tx itself.
//  - The buyback only spends its own budget (burn shares that landed), never other SOL; a buy whose answer got lost is
//    recovered from the saved token balance. Burns are saved before sending, so tokens are never burned twice.
//  - Only one keeper runs at a time (data/keeper.lock).
import bs58 from "bs58";
import fs from "fs";
import path from "path";
import { Keypair, PublicKey, SystemProgram, Transaction, ComputeBudgetProgram } from "@solana/web3.js";
import {
  connection, CLUSTER, SPLIT, MIN_CLAIM_LAMPORTS, MIN_HOLDER_PAYOUT, HOLDER_LIMIT,
  MIN_BURN_LAMPORTS, BOT_MIN, BOT_TARGET, MEMO, DATA, bot, treasury, readJson, writeJson, priorityIxs, state,
} from "./config";
import { sol, splitBy, sigStatus, unwrapWsol, solGained, holders, memoIx, signIxs, sendIxs } from "./util";
import { collectPlan, buyIxs, tokenBalance, burnIx } from "./pump";
import { applyFeed, writeIndex, type FeedEv, type FeedDirty } from "./feed";

type QItem = { id: string; to: string; lamports: string; kind: "holder" | "treasury"; sig?: string; lvbh?: number };
type Ledger = {
  queue: QItem[];
  inflight: { kind: "creator"; sig: string; lvbh: number; at: number } | null;
  carry: Record<string, string>; // holder shares too small to send yet ("_pool" = rounding left over)
  burnBudget: string; burnOwed: string; burnBase?: string; burnTx?: { sig: string; lvbh: number; amount: string };
  totals: { collected: string; treasury: string; holders: string; holderPayments: number; buybackSol: string; burnedRaw: string; botKept: string };
  log: any[]; lastRunAt?: number; lastRunEnd?: number;
  feed: FeedEv[]; feedDirty: FeedDirty; // website feed: events waiting to be written, days/wallet files to re-summarize
};
const fresh = (): Ledger => ({ queue: [], inflight: null, carry: {}, burnBudget: "0", burnOwed: "0", totals: { collected: "0", treasury: "0", holders: "0", holderPayments: 0, buybackSol: "0", burnedRaw: "0", botKept: "0" }, log: [], feed: [], feedDirty: { days: [], shards: [] } });
let L: Ledger = { ...fresh(), ...readJson<Partial<Ledger>>("ledger.json", {}) } as Ledger;
const save = () => { L.log = L.log.slice(-2000); writeJson("ledger.json", L); };
const log = (e: any) => { const x = { t: new Date().toISOString(), ...e }; L.log.push(x); console.log(JSON.stringify(x)); };
const add = (k: keyof Ledger["totals"], v: bigint) => { (L.totals as any)[k] = (BigInt((L.totals as any)[k]) + v).toString(); };
let qn = 0; const qid = () => `${Date.now().toString(36)}-${(qn++).toString(36)}`;
const CRASH = process.env.KEEPER_CRASH_AT || ""; // test hook: plan | postsend | claimsent
const crashIf = (at: string) => { if (CRASH === at) { save(); console.log(JSON.stringify({ ev: "TEST_CRASH", at })); process.exit(0); } };

const coin = () => { const s = state(); if (!s.mint) return null; return { mint: new PublicKey(s.mint) }; };

// SOL the bot holds for others: queued payments, held holder shares, buyback budget
const liabilities = () => L.queue.reduce((a, q) => a + BigInt(q.lamports), 0n) + Object.values(L.carry).reduce((a, v) => a + BigInt(v), 0n) + BigInt(L.burnBudget);

// ---------------- payments ----------------
function enqueue(to: PublicKey | string, lamports: bigint, kind: QItem["kind"]) {
  if (lamports <= 0n) return; const t = typeof to === "string" ? to : to.toBase58();
  const m = L.queue.find((q) => !q.sig && q.to === t && q.kind === kind);
  if (m) m.lamports = (BigInt(m.lamports) + lamports).toString(); else L.queue.push({ id: qid(), to: t, lamports: lamports.toString(), kind });
}
function finalize(items: QItem[], sig: string) {
  const done = new Set(items.map((i) => i.id)); L.queue = L.queue.filter((q) => !done.has(q.id));
  const h = items.filter((i) => i.kind === "holder"); const tr = items.filter((i) => i.kind === "treasury");
  const sum = (a: QItem[]) => a.reduce((x, i) => x + BigInt(i.lamports), 0n);
  if (h.length) { add("holders", sum(h)); L.totals.holderPayments += h.length; L.feed.push({ k: "pay", id: sig, t: Date.now(), items: h.map((i) => [i.to, i.lamports] as [string, string]) }); log({ ev: "holdersPaid", wallets: h.length, total: sol(sum(h)), sig }); }
  if (tr.length) { add("treasury", sum(tr)); log({ ev: "treasuryPaid", total: sol(sum(tr)), sig }); }
}
const RENT_MIN = 890_880n; const BATCH = 16;
async function flush() {
  const b = bot();
  // 1) settle batches sent before (maybe by a run that crashed)
  const sent = new Map<string, QItem[]>(); for (const q of L.queue) if (q.sig) (sent.get(q.sig) || sent.set(q.sig, []).get(q.sig)!).push(q);
  for (const [sig, items] of sent) {
    const st = await sigStatus(sig, items[0].lvbh!);
    if (st === "landed") finalize(items, sig); else if (st !== "unknown") for (const i of items) { delete i.sig; delete i.lvbh; }
    save();
  }
  // 2) send the rest. An empty wallet (0 SOL) must get at least the rent minimum in one transfer, else the whole tx fails.
  const unsent = L.queue.filter((q) => !q.sig); if (!unsent.length) return;
  const dests = [...new Set(unsent.map((q) => q.to))]; const empty = new Set<string>();
  for (let i = 0; i < dests.length; i += 100) (await connection.getMultipleAccountsInfo(dests.slice(i, i + 100).map((d) => new PublicKey(d)))).forEach((a, j) => { if (!a || a.lamports === 0) empty.add(dests[i + j]); });
  for (const kind of ["treasury", "holder"] as const) {
    const items = unsent.filter((q) => q.kind === kind && !(empty.has(q.to) && BigInt(q.lamports) < RENT_MIN));
    for (let i = 0; i < items.length; i += BATCH) {
      const batch = items.slice(i, i + BATCH);
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
      const tx = new Transaction({ feePayer: b.publicKey, blockhash, lastValidBlockHeight }).add(ComputeBudgetProgram.setComputeUnitLimit({ units: 30_000 + BATCH * 1_000 }), ...priorityIxs(), memoIx(kind === "holder" ? MEMO.holders : MEMO.treasury));
      for (const q of batch) tx.add(SystemProgram.transfer({ fromPubkey: b.publicKey, toPubkey: new PublicKey(q.to), lamports: BigInt(q.lamports) }));
      tx.sign(b); const sig = bs58.encode(tx.signature!);
      for (const q of batch) { q.sig = sig; q.lvbh = lastValidBlockHeight; } save(); // saved BEFORE sending
      try { await connection.sendRawTransaction(tx.serialize(), { maxRetries: 3 }); }
      catch (e: any) { log({ ev: "sendFail", sig, err: String(e.message).slice(0, 160), note: "settled next run" }); return; }
      crashIf("postsend");
      try {
        const r = await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
        if (r.value.err) { for (const q of batch) { delete q.sig; delete q.lvbh; } log({ ev: "txFailed", sig, err: r.value.err }); } else finalize(batch, sig);
      } catch { log({ ev: "unconfirmed", sig, note: "checked again next run" }); }
      save();
    }
  }
}

// ---------------- holders ----------------
async function planHolders(amount: bigint) {
  const c = coin()!; const pool = amount + BigInt(L.carry["_pool"] || "0");
  if (pool <= 0n) return;
  let hm: Map<string, bigint>;
  try { hm = await holders(c.mint); }
  catch (e: any) { L.carry["_pool"] = pool.toString(); log({ ev: "holdersCarried", why: "holder list not readable (RPC)", amount: sol(pool), err: String(e.message).slice(0, 100) }); return; }
  const excl = new Set([bot().publicKey.toBase58(), treasury().toBase58()]);
  // only real wallets: the bonding curve, the pool and other program accounts are off the curve
  // top HOLDER_LIMIT wallets by balance; each gets SOL pro-rata to its holding
  const list = [...hm.entries()].filter(([o]) => !excl.has(o) && PublicKey.isOnCurve(new PublicKey(o)))
    .sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : a[0] < b[0] ? -1 : 1)).slice(0, HOLDER_LIMIT);
  // shares held for wallets that sold out (or fell out of the top list) go back to the pool
  const inList = new Set(list.map(([w]) => w));
  let back = 0n; for (const o of Object.keys(L.carry)) if (o !== "_pool" && !inList.has(o)) { back += BigInt(L.carry[o]); delete L.carry[o]; }
  const total = list.reduce((a, [, v]) => a + v, 0n); const P = pool + back;
  if (total === 0n) { L.carry["_pool"] = P.toString(); log({ ev: "holdersCarried", why: "no eligible holders yet", amount: sol(P) }); return; }
  let used = 0n, n = 0, queued = 0n;
  for (const [o, v] of list) {
    const part = (P * v) / total; used += part;
    const share = part + BigInt(L.carry[o] || "0");
    if (share >= MIN_HOLDER_PAYOUT) { enqueue(o, share, "holder"); delete L.carry[o]; n++; queued += share; } else L.carry[o] = share.toString();
  }
  L.carry["_pool"] = (P - used).toString();
  log({ ev: "holdersPlan", eligible: list.length, queued: n, total: sol(queued) });
  crashIf("plan");
}

// ---------------- split ----------------
async function split(got: bigint, from: string) {
  if (got <= 0n) return;
  add("collected", got);
  const sp = splitBy(got, SPLIT);
  // the bot pays all tx fees: if its own spare SOL is low, it keeps part of the treasury share
  const b = bot(); const free = BigInt(await connection.getBalance(b.publicKey)) - liabilities() - got; // `got` is already in the bot
  let keep = 0n; if (free < BOT_MIN) { keep = BOT_TARGET - free; if (keep > sp.treasury) keep = sp.treasury; if (keep < 0n) keep = 0n; }
  if (keep > 0n) add("botKept", keep);
  enqueue(treasury(), sp.treasury - keep, "treasury");
  L.burnBudget = (BigInt(L.burnBudget) + sp.burn).toString();
  log({ ev: "split", from, got: sol(got), treasury: sol(sp.treasury - keep), botKept: sol(keep), holders: sol(sp.holders), buyback: sol(sp.burn) });
  save();
  await planHolders(sp.holders); save();
}

// ---------------- fee claims ----------------
async function settleClaim(): Promise<boolean> {
  const f = L.inflight; if (!f) return true;
  const st = await sigStatus(f.sig, f.lvbh); if (st === "unknown") return false;
  if (st === "landed") {
    const got = await solGained(f.sig, bot().publicKey);
    if (got === null) { if (Date.now() - f.at < 3_600_000) return false; log({ ev: "claimUnreadable", sig: f.sig, note: "landed but unreadable for an hour; amount not split, check by hand" }); }
    else { await unwrapWsol(bot()).catch(() => {}); log({ ev: "claimCreatorFees", got: sol(got), sig: f.sig }); L.inflight = null; save(); await split(got, "creator"); return true; }
  } else log({ ev: "claimNotLanded", status: st, sig: f.sig });
  L.inflight = null; save(); return true;
}
// the bot created the coin, so pump.fun pays it the creator fee on the curve and in the PumpSwap pool
async function claimFees() {
  const c = coin()!; const b = bot();
  const plan = await collectPlan(c.mint, b.publicKey, MIN_CLAIM_LAMPORTS); if (!plan) return;
  const t = await signIxs(plan.ixs, [b]);
  L.inflight = { kind: "creator", sig: t.sig, lvbh: t.lastValidBlockHeight, at: Date.now() }; save(); // saved BEFORE sending
  await connection.sendRawTransaction(t.tx.serialize(), { maxRetries: 3 }).catch((e) => log({ ev: "claimSendErr", err: String(e.message).slice(0, 120), note: "settled from the saved signature" }));
  crashIf("claimsent");
  for (let k = 0; k < 30 && (await sigStatus(t.sig, t.lastValidBlockHeight)) === "unknown"; k++) await new Promise((r) => setTimeout(r, 2000));
  await settleClaim();
}

// ---------------- buyback & burn ----------------
async function buy(kp: Keypair, lamports: bigint) {
  return sendIxs(await buyIxs(coin()!.mint, lamports, kp.publicKey), [kp]);
}
async function buybackAndBurn() {
  const c = coin()!; const b = bot();
  const bal = () => tokenBalance(c.mint, b.publicKey);
  let owed = BigInt(L.burnOwed);
  if (L.burnTx) { // a burn signed by a run that stopped: settle it first
    const st = await sigStatus(L.burnTx.sig, L.burnTx.lvbh); if (st === "unknown") return;
    if (st === "landed") { owed -= BigInt(L.burnTx.amount); if (owed < 0n) owed = 0n; add("burnedRaw", BigInt(L.burnTx.amount)); L.feed.push({ k: "burn", id: L.burnTx.sig, t: Date.now(), raw: L.burnTx.amount }); log({ ev: "burn", tokens: (Number(L.burnTx.amount) / 1e6).toFixed(2), sig: L.burnTx.sig, note: "landed in an earlier run" }); }
    delete L.burnTx; L.burnOwed = owed.toString(); save();
  }
  if (L.burnBase !== undefined) { const got = (await bal()) - BigInt(L.burnBase); if (got > 0n) { owed += got; log({ ev: "buybackRecovered", tokens: (Number(got) / 1e6).toFixed(2) }); } delete L.burnBase; L.burnOwed = owed.toString(); save(); }
  const budget = BigInt(L.burnBudget); const avail = BigInt(await connection.getBalance(b.publicKey)) - 10_000_000n; // keep 0.01 SOL for fees
  const spend = budget < avail ? budget : avail;
  if (spend >= MIN_BURN_LAMPORTS) {
    const before = await bal(); L.burnBase = before.toString(); save(); // saved BEFORE buying
    try {
      const sig = await buy(b, spend); const got = (await bal()) - before;
      owed += got > 0n ? got : 0n; delete L.burnBase; L.burnOwed = owed.toString(); L.burnBudget = (budget - spend).toString(); add("buybackSol", spend);
      L.feed.push({ k: "buy", id: sig || "buy-" + Date.now(), t: Date.now(), lam: spend.toString(), raw: (got > 0n ? got : 0n).toString() }); save();
      log({ ev: "buyback", spent: sol(spend), tokens: (Number(got) / 1e6).toFixed(2), sig });
    } catch (e: any) {
      const after = await bal().catch(() => null);
      if (after !== null && after > before) { owed += after - before; delete L.burnBase; L.burnOwed = owed.toString(); L.burnBudget = (budget - spend).toString(); add("buybackSol", spend); L.feed.push({ k: "buy", id: "buy-" + Date.now(), t: Date.now(), lam: spend.toString(), raw: (after - before).toString() }); save(); log({ ev: "buyback", spent: sol(spend), note: "landed despite an error" }); }
      else { delete L.burnBase; save(); log({ ev: "buybackFail", err: String(e.message).slice(0, 160), note: "budget kept, next run tries again" }); }
    }
  }
  if (owed <= 0n) return;
  const have = await bal(); const amount = owed < have ? owed : have; if (amount <= 0n) return;
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: b.publicKey, blockhash, lastValidBlockHeight }).add(...priorityIxs(), memoIx(MEMO.burn), burnIx(c.mint, b.publicKey, amount));
  tx.sign(b); const sig = bs58.encode(tx.signature!);
  L.burnTx = { sig, lvbh: lastValidBlockHeight, amount: amount.toString() }; save(); // saved BEFORE sending
  await connection.sendRawTransaction(tx.serialize());
  const cr = await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  if (cr.value.err) { delete L.burnTx; save(); throw new Error("burn tx failed: " + JSON.stringify(cr.value.err)); }
  L.feed.push({ k: "burn", id: sig, t: Date.now(), raw: amount.toString() });
  delete L.burnTx; L.burnOwed = (owed - amount).toString(); add("burnedRaw", amount); save();
  const supply = await connection.getTokenSupply(c.mint);
  log({ ev: "burn", tokens: (Number(amount) / 1e6).toFixed(2), supplyNow: supply.value.uiAmountString, sig });
}

// ---------------- website feed ----------------
async function publishFeed() {
  while (L.feed.length) { applyFeed(L.feed[0], L.feedDirty); L.feed.shift(); save(); }
  const c = coin();
  writeIndex(L.feedDirty, L.totals, { cluster: CLUSTER, venue: "pump.fun", mint: c?.mint.toBase58() || null, bot: bot().publicKey.toBase58(), holderLimit: HOLDER_LIMIT, split: SPLIT });
  L.feedDirty = { days: [], shards: [] }; save();
}

// ---------------- run ----------------
function lock(): () => void {
  fs.mkdirSync(DATA, { recursive: true }); const f = path.join(DATA, "keeper.lock");
  if (fs.existsSync(f)) { const pid = Number(fs.readFileSync(f, "utf8")); let alive = false; try { process.kill(pid, 0); alive = true; } catch (e: any) { alive = e.code === "EPERM"; } if (alive && pid !== process.pid) throw new Error(`another keeper is running (pid ${pid})`); }
  fs.writeFileSync(f, String(process.pid)); return () => { try { fs.unlinkSync(f); } catch {} };
}
export async function runOnce() {
  L = { ...fresh(), ...readJson<Partial<Ledger>>("ledger.json", {}) } as Ledger;
  if (!coin()) { console.log("[keeper] no token launched yet (data/state.json)"); return; }
  L.lastRunAt = Date.now(); save();
  const step = async (name: string, fn: () => Promise<any>) => { try { await fn(); } catch (e: any) { log({ ev: "stepError", step: name, err: String(e.message || e).slice(0, 200) }); } save(); };
  await step("settleClaim", settleClaim);
  await step("flush", flush);
  if (!L.inflight) await step("claimFees", claimFees);
  await step("buyback", buybackAndBurn);
  await step("flush", flush);
  await step("feed", publishFeed);
  L.lastRunEnd = Date.now(); save();
}
if (require.main === module) (async () => {
  if (CLUSTER === "mainnet" && !process.env.TREASURY) throw new Error("set TREASURY in .env");
  const release = lock();
  const i = process.argv.indexOf("--loop"); const every = i > 0 ? Number(process.argv[i + 1] || 300) * 1000 : 0;
  try { do { await runOnce(); if (every) await new Promise((r) => setTimeout(r, every)); } while (every); } finally { release(); }
})().catch((e) => { console.error("[keeper]", e.message || e); process.exit(1); });
