// Keystub vault engine: wraps Blueshift's Winterwallet program
// (winter5vMwvf51xrSVPTxbAAD6qiSTmPeRTSizMCQCa). No program of our own is
// deployed — users pay their own rent and fees.

import {
  Connection,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  AdvancePlan,
  WINTERWALLET_INITIALIZE_TAG,
  WINTERWALLET_PROGRAM_ID,
  createAdvanceInstruction,
  createCloseInstruction,
  createInitializeInstruction,
  createWithdrawInstruction,
  deserializeWinterWalletAccount,
  findWinterWalletPda,
  withComputeBudget,
  estimateLegacyTransactionSize,
} from "../sdk";
import {
  type Master,
  derivePrivkey,
  equalBytes,
  fromHex,
  masterFromMnemonic,
  messageHash,
  recoverRoot,
  rootAt,
  signDigest,
  toHex,
} from "./wots";
import { sha256 } from "@noble/hashes/sha2.js";

export const PROGRAM_ID = WINTERWALLET_PROGRAM_ID;
export const CU_LIMIT = 800_000;
const TX_LIMIT = 1232;

const pos = (child: number) => ({ wallet: 0, parent: 0, child });

export type OnchainState =
  | { kind: "missing"; lamports: number; usedBefore: boolean }
  | { kind: "active"; lamports: number; root: Uint8Array };

/** A signed-but-not-yet-confirmed Advance. Only this exact instruction may be
 * sent at its position: signing a second, different message with the same
 * one-time key would let an attacker forge signatures. */
export interface PendingAdvance {
  walletId: string;
  position: number;
  label: string;
  programId: string;
  keys: { pubkey: string; isSigner: boolean; isWritable: boolean }[];
  data: string; // hex
  digest: string; // hex
  sentSignatures: string[];
  createdAt: number;
}

export interface WalletSigner {
  publicKey: PublicKey;
  signTransaction: <T extends Transaction>(tx: T) => Promise<T>;
}

export class VaultKeys {
  readonly master: Master;
  readonly walletId: Uint8Array;
  readonly pda: PublicKey;

  constructor(mnemonic: string) {
    this.master = masterFromMnemonic(mnemonic);
    this.walletId = rootAt(this.master, pos(0));
    this.pda = findWinterWalletPda(this.walletId)[0];
  }

  get idHex() {
    return toHex(this.walletId);
  }

  rootAt(child: number) {
    return rootAt(this.master, pos(child));
  }

  /** Find the position whose root equals the on-chain root. Scans forward
   * from `hint` (then from 1) and yields to the UI between chunks. */
  async findPosition(
    onchainRoot: Uint8Array,
    hint = 1,
    onProgress?: (n: number) => void,
    maxDepth = 20000,
  ): Promise<number> {
    const tryRange = async (from: number, to: number) => {
      for (let c = from; c <= to; c++) {
        if (equalBytes(this.rootAt(c), onchainRoot)) return c;
        if (c % 25 === 0) {
          onProgress?.(c);
          await new Promise((r) => setTimeout(r, 0));
        }
      }
      return -1;
    };
    const start = Math.max(1, hint);
    let found = await tryRange(start, start + 50);
    if (found < 0 && start > 1) found = await tryRange(1, start - 1);
    if (found < 0) found = await tryRange(start + 51, maxDepth);
    if (found < 0) throw new Error("Could not find the key position for this vault.");
    return found;
  }
}

// ── Chain reads ──────────────────────────────────────────────────────

export async function readState(conn: Connection, pda: PublicKey): Promise<OnchainState> {
  const info = await conn.getAccountInfo(pda, "confirmed");
  if (info && info.owner.equals(PROGRAM_ID) && info.data.length === 65) {
    const acc = deserializeWinterWalletAccount(new Uint8Array(info.data));
    return { kind: "active", lamports: info.lamports, root: acc.root };
  }
  return { kind: "missing", lamports: info?.lamports ?? 0, usedBefore: await wasInitializedBefore(conn, pda) };
}

/** True if the PDA was ever initialized by the Winterwallet program (e.g. it
 * was closed later). Re-activating such a vault would reuse one-time keys. */
async function wasInitializedBefore(conn: Connection, pda: PublicKey): Promise<boolean> {
  const sigs = await conn.getSignaturesForAddress(pda, { limit: 50 }, "confirmed");
  if (!sigs.length) return false;
  // one request per tx (public RPCs refuse batched requests); stop at the first Winterwallet instruction
  for (const s of sigs) {
    if (s.err) continue;
    const tx = await conn.getTransaction(s.signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
    if (!tx || tx.meta?.err) continue;
    const keys = tx.transaction.message.staticAccountKeys;
    for (const ix of tx.transaction.message.compiledInstructions) {
      if (keys[ix.programIdIndex]?.equals(PROGRAM_ID)) return true;
    }
  }
  return false;
}

export interface TokenHolding {
  mint: string;
  ata: string;
  amount: bigint;
  decimals: number;
  uiAmount: string;
  programId: PublicKey;
}

export async function readTokens(conn: Connection, owner: PublicKey): Promise<TokenHolding[]> {
  const out: TokenHolding[] = [];
  for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    const res = await conn.getParsedTokenAccountsByOwner(owner, { programId }, "confirmed");
    for (const { pubkey, account } of res.value) {
      const info = account.data.parsed.info;
      out.push({
        mint: info.mint,
        ata: pubkey.toBase58(),
        amount: BigInt(info.tokenAmount.amount),
        decimals: info.tokenAmount.decimals,
        uiAmount: info.tokenAmount.uiAmountString,
        programId,
      });
    }
  }
  return out;
}

export async function rentForVault(conn: Connection) {
  return conn.getMinimumBalanceForRentExemption(65);
}

// ── Transactions ─────────────────────────────────────────────────────

async function sendWith(conn: Connection, signer: WalletSigner, ixs: TransactionInstruction[]) {
  const tx = new Transaction();
  tx.add(...ixs);
  tx.feePayer = signer.publicKey;
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  const signed = await signer.signTransaction(tx);
  const sig = await conn.sendRawTransaction(signed.serialize(), { preflightCommitment: "confirmed" });
  const res = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  if (res.value.err) throw new Error(`Transaction failed: ${JSON.stringify(res.value.err)}`);
  return sig;
}

function budget(priorityMicroLamports: bigint) {
  return (ixs: TransactionInstruction[]) => withComputeBudget(ixs, CU_LIMIT, priorityMicroLamports);
}

/** Activate a vault: signs position 0 over the Initialize tag and commits to
 * the root of position 1. Afterwards the on-chain root is checked, because the
 * program does not sign the committed root. */
export async function activateVault(
  conn: Connection,
  keys: VaultKeys,
  signer: WalletSigner,
  priority = 20_000n,
) {
  const state = await readState(conn, keys.pda);
  if (state.kind === "active") throw new Error("This vault is already active.");
  if (state.usedBefore)
    throw new Error("These recovery words were used for a vault that was closed. Create a new vault instead.");
  const digest = sha256(WINTERWALLET_INITIALIZE_TAG);
  const sig = signDigest(derivePrivkey(keys.master, pos(0)), digest);
  const nextRoot = keys.rootAt(1);
  const ix = createInitializeInstruction(signer.publicKey, keys.pda, sig, nextRoot);
  const txSig = await sendWith(conn, signer, budget(priority)([ix]));
  const after = await readState(conn, keys.pda);
  if (after.kind !== "active" || !equalBytes(after.root, nextRoot))
    throw new Error("Activation landed with an unexpected key. Do not deposit; create a new vault.");
  return txSig;
}

/** Build + sign an Advance at `position`, wrapping inner CPIs. Returns the
 * pending record which must be persisted BEFORE it is sent. */
export async function signAdvance(
  keys: VaultKeys,
  position: number,
  currentRoot: Uint8Array,
  inner: TransactionInstruction[],
  label: string,
): Promise<PendingAdvance> {
  if (!equalBytes(keys.rootAt(position), currentRoot)) throw new Error("Key position is out of sync.");
  const newRoot = keys.rootAt(position + 1);
  const plan = new AdvancePlan({ walletPda: keys.pda, newRoot, innerInstructions: inner });
  const digest = await plan.digest(keys.walletId, currentRoot);
  const sig = signDigest(derivePrivkey(keys.master, pos(position)), digest);
  if (!equalBytes(recoverRoot(sig, digest), currentRoot)) throw new Error("Self-check of the signature failed.");
  const ix = createAdvanceInstruction(keys.pda, sig, newRoot, inner);
  return {
    walletId: keys.idHex,
    position,
    label,
    programId: ix.programId.toBase58(),
    keys: ix.keys.map((k) => ({ pubkey: k.pubkey.toBase58(), isSigner: k.isSigner, isWritable: k.isWritable })),
    data: toHex(ix.data),
    digest: toHex(digest),
    sentSignatures: [],
    createdAt: Date.now(),
  };
}

export function pendingInstruction(p: PendingAdvance) {
  return new TransactionInstruction({
    programId: new PublicKey(p.programId),
    keys: p.keys.map((k) => ({ pubkey: new PublicKey(k.pubkey), isSigner: k.isSigner, isWritable: k.isWritable })),
    data: Buffer.from(fromHex(p.data)),
  });
}

/** The 22 digest bytes the one-time key revealed — drawn as the punch card. */
export function punchPattern(p: Pick<PendingAdvance, "digest">) {
  return Array.from(fromHex(p.digest).slice(0, 22));
}

export async function sendPending(
  conn: Connection,
  signer: WalletSigner,
  p: PendingAdvance,
  onSent: (sig: string) => void,
  priority = 20_000n,
) {
  const ixs = budget(priority)([pendingInstruction(p)]);
  const size = estimateLegacyTransactionSize(signer.publicKey, ixs);
  if (size > TX_LIMIT) throw new Error(`Transaction too large (${size} bytes).`);
  const tx = new Transaction();
  tx.add(...ixs);
  tx.feePayer = signer.publicKey;
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  const signed = await signer.signTransaction(tx);
  const sig = await conn.sendRawTransaction(signed.serialize(), { preflightCommitment: "confirmed" });
  onSent(sig);
  const res = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  if (res.value.err) throw new Error(`Transaction failed: ${JSON.stringify(res.value.err)}`);
  return sig;
}

// ── Inner instruction builders ───────────────────────────────────────

export const innerWithdrawSol = (keys: VaultKeys, to: PublicKey, lamports: bigint) => [
  createWithdrawInstruction(keys.pda, to, lamports),
];

export const innerClose = (keys: VaultKeys, to: PublicKey) => [createCloseInstruction(keys.pda, to)];

export function innerSendToken(keys: VaultKeys, t: TokenHolding, to: PublicKey, amount: bigint) {
  const mint = new PublicKey(t.mint);
  const dest = getAssociatedTokenAddressSync(mint, to, true, t.programId, ASSOCIATED_TOKEN_PROGRAM_ID);
  return [
    createTransferCheckedInstruction(new PublicKey(t.ata), mint, dest, keys.pda, amount, t.decimals, [], t.programId),
  ];
}

/** Recipient token account must exist before the vault can send to it. */
export async function ensureRecipientAta(
  conn: Connection,
  signer: WalletSigner,
  t: TokenHolding,
  to: PublicKey,
) {
  const mint = new PublicKey(t.mint);
  const dest = getAssociatedTokenAddressSync(mint, to, true, t.programId, ASSOCIATED_TOKEN_PROGRAM_ID);
  if (await conn.getAccountInfo(dest, "confirmed")) return null;
  return sendWith(conn, signer, [
    createAssociatedTokenAccountIdempotentInstruction(signer.publicKey, dest, to, mint, t.programId),
  ]);
}

// ── Deposits from the connected wallet ───────────────────────────────

export function depositSol(conn: Connection, signer: WalletSigner, keys: VaultKeys, lamports: bigint) {
  return sendWith(conn, signer, [
    SystemProgram.transfer({ fromPubkey: signer.publicKey, toPubkey: keys.pda, lamports }),
  ]);
}

export async function depositToken(
  conn: Connection,
  signer: WalletSigner,
  keys: VaultKeys,
  mintStr: string,
  uiAmount: string,
) {
  const mint = new PublicKey(mintStr);
  const mintInfo = await conn.getParsedAccountInfo(mint, "confirmed");
  if (!mintInfo.value) throw new Error("Token mint not found.");
  const programId = mintInfo.value.owner;
  if (!programId.equals(TOKEN_PROGRAM_ID) && !programId.equals(TOKEN_2022_PROGRAM_ID))
    throw new Error("That address is not a token mint.");
  const decimals = (mintInfo.value.data as { parsed: { info: { decimals: number } } }).parsed.info.decimals;
  const amount = toBaseUnits(uiAmount, decimals);
  const from = getAssociatedTokenAddressSync(mint, signer.publicKey, false, programId);
  const to = getAssociatedTokenAddressSync(mint, keys.pda, true, programId);
  return sendWith(conn, signer, [
    createAssociatedTokenAccountIdempotentInstruction(signer.publicKey, to, keys.pda, mint, programId),
    createTransferCheckedInstruction(from, mint, to, signer.publicKey, amount, decimals, [], programId),
  ]);
}

// ── Units ────────────────────────────────────────────────────────────

export function toBaseUnits(ui: string, decimals: number): bigint {
  const s = ui.trim();
  if (!/^\d*(\.\d*)?$/.test(s) || s === "" || s === ".") throw new Error("Enter a valid amount.");
  const [w, f = ""] = s.split(".");
  if (f.length > decimals) throw new Error(`Max ${decimals} decimals.`);
  const v = BigInt(w || "0") * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
  if (v <= 0n) throw new Error("Amount must be more than 0.");
  return v;
}

export const solToLamports = (ui: string) => toBaseUnits(ui, 9);
export const fmtSol = (lamports: number | bigint) =>
  (Number(lamports) / LAMPORTS_PER_SOL).toLocaleString(undefined, { maximumFractionDigits: 9 });

export { messageHash };
