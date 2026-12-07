import { Keypair, PublicKey, Transaction, TransactionInstruction, TransactionMessage, VersionedTransaction, ComputeBudgetProgram, sendAndConfirmTransaction } from "@solana/web3.js";
import { NATIVE_MINT, getAssociatedTokenAddressSync, createCloseAccountInstruction } from "@solana/spl-token";
import bs58 from "bs58";
import { connection, RPC, MEMO_PROGRAM, TOKEN_PROGRAM, priorityIxs } from "./config";

export const sol = (l: bigint | number) => (Number(l) / 1e9).toFixed(6);
export const memoIx = (text: string) => new TransactionInstruction({ programId: MEMO_PROGRAM, keys: [], data: Buffer.from(text, "utf8") });

/** split `amount` by integer weights; the remainder goes to the first key */
export function splitBy<T extends Record<string, number>>(amount: bigint, weights: T): Record<keyof T, bigint> {
  const total = BigInt(Object.values(weights).reduce((a, b) => a + b, 0));
  const out = {} as Record<keyof T, bigint>; let used = 0n;
  for (const k of Object.keys(weights) as (keyof T)[]) { out[k] = (amount * BigInt(weights[k])) / total; used += out[k]; }
  out[Object.keys(weights)[0] as keyof T] += amount - used;
  return out;
}

/** status of a signature saved before sending */
export async function sigStatus(sig: string, lvbh: number): Promise<"landed" | "failed" | "expired" | "unknown"> {
  const st = (await connection.getSignatureStatuses([sig], { searchTransactionHistory: true })).value[0];
  if (st) return st.err ? "failed" : st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized" ? "landed" : "unknown";
  return (await connection.getBlockHeight("confirmed")) > lvbh + 30 ? "expired" : "unknown";
}

export async function unwrapWsol(owner: Keypair) {
  const ata = getAssociatedTokenAddressSync(NATIVE_MINT, owner.publicKey);
  if (!(await connection.getAccountInfo(ata))) return;
  await sendAndConfirmTransaction(connection, new Transaction().add(createCloseAccountInstruction(ata, owner.publicKey, owner.publicKey)), [owner]);
}

/** SOL that `owner` gained in a landed tx (lamports + WSOL), fees it paid added back. null = not readable yet */
export async function solGained(sig: string, owner: PublicKey): Promise<bigint | null> {
  const tx = await connection.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }).catch(() => null);
  if (!tx?.meta) return null;
  const keys = tx.transaction.message.getAccountKeys({ accountKeysFromLookups: tx.meta.loadedAddresses }).keySegments().flat().map((k) => k.toBase58());
  const i = keys.indexOf(owner.toBase58()); if (i < 0) return 0n;
  let d = BigInt(tx.meta.postBalances[i]) - BigInt(tx.meta.preBalances[i]);
  if (i === 0) d += BigInt(tx.meta.fee);
  // the owner's WSOL account: its lamports are rent + wrapped SOL. Counting its lamport change makes rent moved between the
  // owner and that account cancel out, and wrapped SOL that stays there still counts as gained.
  const w = keys.indexOf(getAssociatedTokenAddressSync(NATIVE_MINT, owner).toBase58());
  if (w >= 0) d += BigInt(tx.meta.postBalances[w]) - BigInt(tx.meta.preBalances[w]);
  return d;
}

/** token holders of the coin (Token-2022): owner -> raw amount. An RPC error THROWS (never "nobody holds it").
 *  Token-2022 accounts differ in size (extensions), so the scan filters on the mint only. */
export async function holders(mint: PublicKey): Promise<Map<string, bigint>> {
  const m = new Map<string, bigint>(); const mintBytes = mint.toBuffer();
  const rows = await connection.getProgramAccounts(TOKEN_PROGRAM, {
    commitment: "confirmed", encoding: "base64", dataSlice: { offset: 0, length: 72 },
    filters: [{ memcmp: { offset: 0, bytes: mint.toBase58() } }],
  } as any);
  for (const r of rows as unknown as { account: { data: Buffer } }[]) {
    const d = r.account.data as Buffer;
    if (d.length !== 72 || !d.subarray(0, 32).equals(mintBytes)) throw new Error("holder scan returned an account of another mint");
    const amt = d.readBigUInt64LE(64); if (amt === 0n) continue;
    const o = new PublicKey(d.subarray(32, 64)).toBase58(); m.set(o, (m.get(o) || 0n) + amt);
  }
  return m;
}
export { RPC };

/** sign instructions as a v0 tx paid by signers[0]; returns it with its signature, NOT sent */
export async function signIxs(ixs: TransactionInstruction[], signers: Keypair[], cuLimit = 400_000) {
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const msg = new TransactionMessage({ payerKey: signers[0].publicKey, recentBlockhash: blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit }), ...priorityIxs(), ...ixs] }).compileToV0Message();
  const tx = new VersionedTransaction(msg); tx.sign(signers);
  return { tx, sig: bs58.encode(tx.signatures[0]), blockhash, lastValidBlockHeight };
}
/** sign, send and wait for confirmation; throws if it failed on-chain */
export async function sendIxs(ixs: TransactionInstruction[], signers: Keypair[], cuLimit?: number): Promise<string> {
  const t = await signIxs(ixs, signers, cuLimit);
  await connection.sendRawTransaction(t.tx.serialize(), { maxRetries: 3 });
  const c = await connection.confirmTransaction({ signature: t.sig, blockhash: t.blockhash, lastValidBlockHeight: t.lastValidBlockHeight }, "confirmed");
  if (c.value.err) throw new Error("tx failed: " + JSON.stringify(c.value.err));
  return t.sig;
}
