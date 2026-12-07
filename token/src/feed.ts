// Public activity feed for the website: every buyback, every burn and every SOL payment to holders,
// written as plain JSON files under data/<cluster>/feed/ (served by feed-server.ts).
// Each event is queued in the ledger in the same save that records it, then applied here.
// Applying is idempotent (deduped by id), so a crash in the middle never loses or doubles an entry.
import fs from "fs";
import path from "path";
import { DATA } from "./config";

export const FEED = path.join(DATA, "feed");
export type FeedEv =
  | { k: "pay"; id: string; t: number; items: [string, string][] }   // one holder payout tx: [wallet, lamports]
  | { k: "burn"; id: string; t: number; raw: string }                // tokens burned (raw, 6 decimals)
  | { k: "buy"; id: string; t: number; lam: string; raw: string };   // SOL spent on buyback, tokens bought
export type FeedDirty = { days: string[]; shards: number[] };

type Day = {
  day: string;
  buys: { id: string; t: number; lam: string; raw: string }[];
  burns: { id: string; t: number; raw: string }[];
  payouts: { id: string; t: number; lam: string; items: [string, string][] }[];
};
type Shard = Record<string, { lam: string; n: number; last: [string, number, string][] }>;
const KEEP_PER_WALLET = 25;

const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);
const dayFile = (d: string) => path.join(FEED, "days", d + ".json");
const shardOf = (w: string) => w.charCodeAt(0);
const shardFile = (c: number) => path.join(FEED, "w", c + ".json");
function rd<T>(f: string, def: T): T { return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : def; } // a corrupt file THROWS, never resets
function wr(f: string, v: unknown) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(v)); fs.renameSync(tmp, f);
}

/** apply one event to its day file (and, for payouts, to each wallet's record). Safe to repeat. */
export function applyFeed(ev: FeedEv, dirty: FeedDirty) {
  const d = dayOf(ev.t); const f = dayFile(d);
  const day = rd<Day>(f, { day: d, buys: [], burns: [], payouts: [] });
  if (ev.k === "buy" && !day.buys.some((x) => x.id === ev.id)) day.buys.push({ id: ev.id, t: ev.t, lam: ev.lam, raw: ev.raw });
  if (ev.k === "burn" && !day.burns.some((x) => x.id === ev.id)) day.burns.push({ id: ev.id, t: ev.t, raw: ev.raw });
  if (ev.k === "pay" && !day.payouts.some((x) => x.id === ev.id)) {
    const lam = ev.items.reduce((a, [, l]) => a + BigInt(l), 0n);
    day.payouts.push({ id: ev.id, t: ev.t, lam: lam.toString(), items: ev.items });
  }
  wr(f, day);
  if (!dirty.days.includes(d)) dirty.days.push(d);
  if (ev.k !== "pay") return;
  const by = new Map<number, [string, string][]>();
  for (const it of ev.items) { const c = shardOf(it[0]); (by.get(c) || by.set(c, []).get(c)!).push(it); }
  for (const [c, items] of by) {
    const s = rd<Shard>(shardFile(c), {});
    for (const [w, l] of items) {
      const r = s[w] || (s[w] = { lam: "0", n: 0, last: [] });
      if (r.last.some((x) => x[0] === ev.id)) continue;
      r.lam = (BigInt(r.lam) + BigInt(l)).toString(); r.n++;
      r.last.unshift([ev.id, ev.t, l]); r.last = r.last.slice(0, KEEP_PER_WALLET);
    }
    wr(shardFile(c), s);
    if (!dirty.shards.includes(c)) dirty.shards.push(c);
  }
}

/** rewrite index.json: all-time totals + a summary per day (recomputed for the days that changed) */
export function writeIndex(dirty: FeedDirty, totals: { holders: string; holderPayments: number; burnedRaw: string; buybackSol: string }, meta: Record<string, unknown>) {
  const f = path.join(FEED, "index.json");
  const idx = rd<any>(f, { days: {}, shards: {} });
  for (const d of dirty.days) {
    const day = rd<Day | null>(dayFile(d), null); if (!day) continue;
    const sum = (a: { raw?: string; lam?: string }[], k: "raw" | "lam") => a.reduce((x, y) => x + BigInt(y[k] || "0"), 0n).toString();
    idx.days[d] = {
      buys: day.buys.length, buyLam: sum(day.buys, "lam"), boughtRaw: sum(day.buys, "raw"),
      burns: day.burns.length, burnedRaw: sum(day.burns, "raw"),
      payoutTxs: day.payouts.length, payments: day.payouts.reduce((a, p) => a + p.items.length, 0), paidLam: sum(day.payouts, "lam"),
    };
  }
  for (const c of dirty.shards) idx.shards[c] = Object.keys(rd<Shard>(shardFile(c), {})).length;
  const walletsPaid = Object.values(idx.shards as Record<string, number>).reduce((a, n) => a + n, 0);
  wr(f, {
    ...idx, ...meta, updated: Date.now(),
    totals: { holdersLam: totals.holders, holderPayments: totals.holderPayments, walletsPaid, burnedRaw: totals.burnedRaw, buybackLam: totals.buybackSol },
  });
}
