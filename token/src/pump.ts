// Everything the bot does on pump.fun, built on the official @pump-fun/pump-sdk (4.3.1).
//  - create_v2 coins are Token-2022 with 6 decimals; the bot is the creator, so every creator fee is ours.
//  - Creator fees wait in three places: the curve's bucket (v3 trades), the PumpSwap pool's bucket (after graduation)
//    and the creator vaults. Collecting = sweep both buckets, then collect both vaults, in one transaction.
//  - Buyback: on the bonding curve until it completes, then in the canonical PumpSwap pool.
import BN from "bn.js";
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { NATIVE_MINT, getAssociatedTokenAddressSync, createBurnCheckedInstruction, getAccount } from "@solana/spl-token";
import { OnlinePumpSdk, PUMP_SDK, bondingCurvePda, canonicalPumpPoolPda, getBuyV3TokenAmountFromQuoteAmount } from "@pump-fun/pump-sdk";
import { OnlinePumpAmmSdk, PUMP_AMM_SDK } from "@pump-fun/pump-sdk/swap";
import { connection, TOKEN_PROGRAM, TOKEN_DECIMALS, BURN_SLIPPAGE_PCT } from "./config";

let online: OnlinePumpSdk | null = null, onlineAmm: OnlinePumpAmmSdk | null = null;
export const pumpSdk = () => (online ??= new OnlinePumpSdk(connection));
export const ammSdk = () => (onlineAmm ??= new OnlinePumpAmmSdk(connection));
const big = (b: BN) => BigInt(b.toString());
const bn = (b: bigint) => new BN(b.toString());

export type Phase = "curve" | "migrating" | "pool" | "missing";
/** where the coin trades right now */
export async function phase(mint: PublicKey): Promise<Phase> {
  const info = await connection.getAccountInfo(bondingCurvePda(mint), "confirmed");
  if (!info) return "missing";
  if (!PUMP_SDK.decodeBondingCurve(info).complete) return "curve";
  return (await connection.getAccountInfo(canonicalPumpPoolPda(mint), "confirmed")) ? "pool" : "migrating";
}

/** instructions that move every waiting creator fee to the bot, and how much that is (null = too little) */
export async function collectPlan(mint: PublicKey, creator: PublicKey, min: bigint): Promise<{ ixs: TransactionInstruction[]; total: bigint } | null> {
  const sdk = pumpSdk(); const ixs: TransactionInstruction[] = []; let buckets = 0n;
  const curve = await sdk.fetchBondingCurve(mint).catch(() => null);
  if (curve && !curve.creatorFee.isZero()) {
    buckets += big(curve.creatorFee);
    ixs.push(await PUMP_SDK.sweepCreatorFeeInstruction({ payer: creator, mint, creator, quoteMint: NATIVE_MINT }));
  }
  if (curve?.complete) {
    const poolKey = canonicalPumpPoolPda(mint);
    const pool = await ammSdk().fetchPool(poolKey).catch(() => null);
    if (pool && !pool.creatorFees.isZero() && pool.coinCreator.equals(creator)) {
      buckets += big(pool.creatorFees);
      ixs.push(await ammSdk().sweepCreatorFeeInstruction(poolKey, creator));
    }
  }
  const total = big(await sdk.getCreatorVaultBalanceBothPrograms(creator)) + buckets;
  if (total < min) return null;
  ixs.push(...(await sdk.collectCoinCreatorFeeInstructions(creator, creator)));
  return { ixs, total };
}

/** instructions that spend `lamports` of SOL buying the coin, on the curve or in the pool */
export async function buyIxs(mint: PublicKey, lamports: bigint, buyer: PublicKey): Promise<TransactionInstruction[]> {
  const sdk = pumpSdk(); const quoteAmount = bn(lamports); const ph = await phase(mint);
  if (ph === "curve") {
    const [global, feeConfig, st] = await Promise.all([sdk.fetchGlobal(), sdk.fetchFeeConfig(), sdk.fetchBuyState(mint, buyer, TOKEN_PROGRAM)]);
    return PUMP_SDK.buyExactQuoteInV3Instructions({
      bondingCurve: st.bondingCurve, associatedUserAccountInfo: st.associatedUserAccountInfo, mint, user: buyer, quoteAmount,
      amount: getBuyV3TokenAmountFromQuoteAmount({ global, feeConfig, mintSupply: st.bondingCurve.tokenTotalSupply, bondingCurve: st.bondingCurve, amount: quoteAmount, curveBaseTokenBalance: st.curveBaseTokenBalance }),
      slippage: BURN_SLIPPAGE_PCT, tokenProgram: TOKEN_PROGRAM, quoteTokenProgram: st.quoteTokenProgram,
    });
  }
  if (ph !== "pool") throw new Error(`coin is ${ph}, buy next run`);
  const state = await ammSdk().swapSolanaState(canonicalPumpPoolPda(mint), buyer);
  return PUMP_AMM_SDK.buyQuoteInput(state, quoteAmount, BURN_SLIPPAGE_PCT);
}

export const tokenAta = (mint: PublicKey, owner: PublicKey) => getAssociatedTokenAddressSync(mint, owner, true, TOKEN_PROGRAM);
/** the owner's token balance: 0 if it has no token account; an RPC error THROWS (never a false 0) */
export async function tokenBalance(mint: PublicKey, owner: PublicKey): Promise<bigint> {
  const ata = tokenAta(mint, owner);
  if (!(await connection.getAccountInfo(ata, "confirmed"))) return 0n;
  return (await getAccount(connection, ata, "confirmed", TOKEN_PROGRAM)).amount;
}
export const burnIx = (mint: PublicKey, owner: PublicKey, amount: bigint) =>
  createBurnCheckedInstruction(tokenAta(mint, owner), mint, owner, amount, TOKEN_DECIMALS, [], TOKEN_PROGRAM);
