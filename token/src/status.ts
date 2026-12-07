// What the bot holds, what it owes, and the running totals.  npm run status
import { PublicKey } from "@solana/web3.js";
import { connection, CLUSTER, SPLIT, bot, treasury, readJson, state } from "./config";
import { sol } from "./util";
import { phase, pumpSdk } from "./pump";
(async () => {
  const s = state(); const L: any = readJson("ledger.json", {}); const b = bot().publicKey;
  console.log(`[status] ${CLUSTER}  split treasury ${SPLIT.treasury} / holders ${SPLIT.holders} / burn ${SPLIT.burn}\n  bot      ${b.toBase58()}  ${sol(await connection.getBalance(b))} SOL\n  treasury ${treasury().toBase58()}  ${sol(await connection.getBalance(treasury()))} SOL`);
  console.log("  state", s);
  if (s.mint) {
    const m = new PublicKey(s.mint); const sup = await connection.getTokenSupply(m);
    console.log(`  supply ${sup.value.uiAmountString}  phase ${await phase(m)}  creator vaults ${sol(BigInt((await pumpSdk().getCreatorVaultBalanceBothPrograms(b)).toString()))} SOL`);
  }
  const owe = (L.queue || []).reduce((a: bigint, q: any) => a + BigInt(q.lamports), 0n);
  console.log(`  queued payments ${sol(owe)} SOL (${(L.queue || []).length}), buyback budget ${sol(BigInt(L.burnBudget || 0))}, tokens to burn ${(Number(L.burnOwed || 0) / 1e6).toFixed(2)}`);
  if (L.totals) console.log("  totals", Object.fromEntries(Object.entries(L.totals).map(([k, v]) => [k, k === "holderPayments" ? v : k === "burnedRaw" ? (Number(v) / 1e6).toFixed(2) + " tokens" : sol(BigInt(v as string)) + " SOL"])));
})().catch((e) => { console.error(e.message || e); process.exit(1); });
