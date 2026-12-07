// DEVNET ONLY: test trades by trader1-3 on the pump.fun curve (or PumpSwap pool) to create creator fees.
//   npm run devnet:trade -- <rounds> [--buy <SOL each>]
import BN from "bn.js";
import { PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { PUMP_SDK, getSellSolAmountFromTokenAmount, canonicalPumpPoolPda } from "@pump-fun/pump-sdk";
import { PUMP_AMM_SDK } from "@pump-fun/pump-sdk/swap";
import { CLUSTER, TOKEN_PROGRAM, loadKp, state } from "./config";
import { sendIxs } from "./util";
import { buyIxs, phase, pumpSdk, ammSdk, tokenBalance } from "./pump";
if (CLUSTER !== "devnet") throw new Error("devnet only");
const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : ""; };
(async () => {
  const mint = new PublicKey(state().mint!); const rounds = Number(process.argv[2] || 2); const fixed = Number(arg("--buy") || 0);
  const traders = ["trader1", "trader2", "trader3"].map(loadKp);
  for (let i = 0; i < rounds; i++) for (const t of traders) {
    const bal = await tokenBalance(mint, t.publicKey);
    const sell = !fixed && bal > 0n && Math.random() < 0.35;
    const lam = BigInt(Math.round((fixed || 0.01 + Math.random() * 0.03) * LAMPORTS_PER_SOL));
    try {
      const ph = await phase(mint); let ixs;
      if (!sell) ixs = await buyIxs(mint, lam, t.publicKey);
      else if (ph === "curve") {
        const sdk = pumpSdk(); const [global, feeConfig, st] = await Promise.all([sdk.fetchGlobal(), sdk.fetchFeeConfig(), sdk.fetchSellState(mint, t.publicKey, TOKEN_PROGRAM)]);
        const amount = new BN((bal / 2n).toString());
        ixs = await PUMP_SDK.sellV3Instructions({ bondingCurve: st.bondingCurve, mint, user: t.publicKey, amount, tokenProgram: TOKEN_PROGRAM,
          quoteAmount: getSellSolAmountFromTokenAmount({ global, feeConfig, mintSupply: st.bondingCurve.tokenTotalSupply, bondingCurve: st.bondingCurve, amount }), slippage: 5 });
      } else ixs = await PUMP_AMM_SDK.sellBaseInput(await ammSdk().swapSolanaState(canonicalPumpPoolPda(mint), t.publicKey), new BN((bal / 2n).toString()), 5);
      const sig = await sendIxs(ixs, [t]);
      console.log(ph, sell ? "sell" : "buy ", sell ? "" : Number(lam) / 1e9, t.publicKey.toBase58().slice(0, 6), sig);
    } catch (e: any) { console.log("trade fail", e.message?.slice(0, 200)); }
  }
})().catch((e) => { console.error(e.message || e); process.exit(1); });
