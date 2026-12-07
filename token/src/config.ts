// Keystub token: one coin launched on pump.fun, created by our bot. Every fee we get arrives in SOL.
//
// pump.fun sets the trading fees itself (read on-chain, Dec 7 2026):
//   bonding curve : 1.25% per trade = 0.95% pump.fun + 0.30% creator fee
//   after graduation (PumpSwap pool): creator fee 0.95% down to 0.05% as the market cap grows, set by pump.fun's fee tiers
// The bot is the coin's creator, so it collects the creator fee (both phases) and splits it:
//   SPLIT_TREASURY / SPLIT_HOLDERS / SPLIT_BURN  (default 75 / 0 / 25: treasury 75%, buyback & burn 25%, holders nothing)
import { PublicKey, Keypair, Connection, ComputeBudgetProgram } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import fs from "fs";
import path from "path";
import bs58 from "bs58";
import "dotenv/config";

const CLUSTER_RAW = (process.env.CLUSTER || "devnet").trim();
if (CLUSTER_RAW !== "devnet" && CLUSTER_RAW !== "mainnet") throw new Error(`CLUSTER must be "devnet" or "mainnet" (it is "${CLUSTER_RAW}")`);
export const CLUSTER = CLUSTER_RAW as "devnet" | "mainnet";
export const RPC = process.env.RPC_URL || (CLUSTER === "devnet" ? "https://api.devnet.solana.com" : "https://api.mainnet-beta.solana.com");
export const connection = new Connection(RPC, "confirmed");

// pump.fun create_v2 coins: Token-2022, 6 decimals
export const TOKEN_PROGRAM = TOKEN_2022_PROGRAM_ID;
export const TOKEN_DECIMALS = 6;

// split of every creator fee we collect (integer weights)
const w = (k: string, d: number) => { const v = Number(process.env[k] ?? d); if (!Number.isInteger(v) || v < 0) throw new Error(`${k} must be a whole number >= 0`); return v; };
export const SPLIT = { treasury: w("SPLIT_TREASURY", 75), holders: w("SPLIT_HOLDERS", 0), burn: w("SPLIT_BURN", 25) } as const;
if (SPLIT.treasury + SPLIT.holders + SPLIT.burn === 0) throw new Error("SPLIT_TREASURY + SPLIT_HOLDERS + SPLIT_BURN must be more than 0");

export const MIN_CLAIM_LAMPORTS = BigInt(process.env.MIN_CLAIM_LAMPORTS || 500_000);       // don't collect less than 0.0005 SOL
export const HOLDER_LIMIT = Number(process.env.HOLDER_LIMIT || 5000);                       // only the top 5000 holders (by balance) get SOL
export const MIN_HOLDER_PAYOUT = BigInt(process.env.MIN_HOLDER_PAYOUT_LAMPORTS || 100_000); // 0.0001 SOL; smaller shares wait
export const MIN_BURN_LAMPORTS = BigInt(process.env.MIN_BURN_LAMPORTS || 1_000_000);         // buy back once 0.001 SOL is ready
export const BURN_SLIPPAGE_PCT = Number(process.env.BURN_SLIPPAGE_PCT || 1);                 // 1%
// the bot pays every transaction fee itself; when its own spare SOL drops below BOT_MIN it keeps part of the treasury share
export const BOT_MIN = BigInt(Math.round(Number(process.env.BOT_MIN_SOL || 0.02) * 1e9));
export const BOT_TARGET = BigInt(Math.round(Number(process.env.BOT_TARGET_SOL || 0.05) * 1e9));

// memo tags: the website finds the bot's payouts and burns on-chain by these
export const MEMO_PROGRAM = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
export const MEMO = { holders: "keystub:holders", treasury: "keystub:treasury", burn: "keystub:burn" } as const;

export const ROOT = path.resolve(__dirname, "..");
// devnet and mainnet never share files: data/<cluster>/ and keys/<cluster>/
export const DATA = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, "data", CLUSTER);
export const KEYS = path.join(ROOT, "keys", CLUSTER);

export function loadKp(name: string): Keypair {
  const env = (process.env["KEY_" + name.toUpperCase()] || "").trim();
  if (env) return Keypair.fromSecretKey(env.startsWith("[") ? Uint8Array.from(JSON.parse(env)) : bs58.decode(env));
  const f = path.join(KEYS, name + ".json");
  if (!fs.existsSync(f)) throw new Error(`no key for "${name}": set KEY_${name.toUpperCase()} in .env or create keys/${CLUSTER}/${name}.json`);
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f, "utf8"))));
}
export function saveKp(name: string, kp: Keypair) {
  fs.mkdirSync(KEYS, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(KEYS, name + ".json"), JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
}
export const bot = () => loadKp("bot");
export function treasury(): PublicKey {
  const t = (process.env.TREASURY || "").trim();
  if (t) return new PublicKey(t);
  if (CLUSTER === "mainnet") throw new Error("set TREASURY (your wallet address) in .env");
  return loadKp("treasury").publicKey; // devnet test wallet
}

export function readJson<T>(name: string, def: T): T {
  const f = path.join(DATA, name);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : def;
}
// atomic write: temp file then rename
export function writeJson(name: string, v: unknown) {
  fs.mkdirSync(DATA, { recursive: true });
  const f = path.join(DATA, name), tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(v, null, 2));
  fs.renameSync(tmp, f);
}
export const priorityIxs = () => {
  const p = Number(process.env.PRIORITY_MICROLAMPORTS || 0);
  return p > 0 ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: Math.floor(p) })] : [];
};
export type State = { mint?: string; name?: string; symbol?: string; launchTx?: string; launchedAt?: number };
export const state = () => readJson<State>("state.json", {});
