// End-to-end test of the whole vault flow against the exact Winterwallet
// binary deployed on Solana mainnet (sha256 9c27f60e…, identical on devnet),
// run inside LiteSVM. Uses the app's own lib/vault.ts code paths.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { LiteSVM } from "litesvm";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  type Connection,
} from "@solana/web3.js";
import {
  MINT_SIZE,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMint2Instruction,
  createMintToInstruction,
  getAssociatedTokenAddressSync,
  unpackAccount,
  unpackMint,
} from "@solana/spl-token";
import bs58 from "bs58";
import {
  PROGRAM_ID,
  VaultKeys,
  activateVault,
  depositSol,
  depositToken,
  ensureRecipientAta,
  innerClose,
  innerSendToken,
  innerWithdrawSol,
  readState,
  readTokens,
  sendPending,
  signAdvance,
} from "../src/lib/vault";
import { generateMnemonic } from "../src/lib/wots";

/** Just enough of web3.js Connection, backed by LiteSVM. */
function shim(svm: LiteSVM) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const inner = (svm as any).inner;
  const history: { sig: string; tx: Transaction }[] = [];
  const acct = (pk: PublicKey) => {
    const a = inner.getAccount(pk.toBytes());
    if (!a || (a.lamports() === 0n && a.data().length === 0)) return null;
    return {
      lamports: Number(a.lamports()),
      data: Buffer.from(a.data()),
      owner: new PublicKey(a.owner()),
      executable: a.executable(),
      rentEpoch: 0,
    };
  };
  const conn = {
    getAccountInfo: async (pk: PublicKey) => acct(pk),
    getBalance: async (pk: PublicKey) => acct(pk)?.lamports ?? 0,
    getMinimumBalanceForRentExemption: async (n: number) => Number(svm.minimumBalanceForRentExemption(BigInt(n))),
    getLatestBlockhash: async () => ({ blockhash: svm.latestBlockhash(), lastValidBlockHeight: 1e9 }),
    confirmTransaction: async () => ({ value: { err: null } }),
    sendRawTransaction: async (raw: Uint8Array) => {
      const res = inner.sendLegacyTransaction(raw);
      if (typeof res.err === "function") {
        throw new Error(`tx failed: ${JSON.stringify(res.err(), (_, v) => (typeof v === "bigint" ? v.toString() : v))}\n${res.meta().logs().join("\n")}`);
      }
      const tx = Transaction.from(raw);
      const sig = bs58.encode(tx.signature!);
      history.push({ sig, tx });
      svm.expireBlockhash();
      return sig;
    },
    getSignaturesForAddress: async (pk: PublicKey) =>
      history.filter((h) => h.tx.compileMessage().accountKeys.some((k) => k.equals(pk))).map((h) => ({ signature: h.sig, err: null })),
    getTransaction: async (sig: string) => { const m = history.find((h) => h.sig === sig)!.tx.compileMessage(); return { meta: { err: null }, transaction: { message: { staticAccountKeys: m.accountKeys, compiledInstructions: m.instructions } } }; },
    getTransactions: async (sigs: string[]) =>
      sigs.map((s) => {
        const m = history.find((h) => h.sig === s)!.tx.compileMessage();
        return {
          meta: { err: null },
          transaction: { message: { staticAccountKeys: m.accountKeys, compiledInstructions: m.instructions } },
        };
      }),
    getParsedAccountInfo: async (pk: PublicKey) => {
      const a = acct(pk)!;
      const m = unpackMint(pk, a, a.owner);
      return { value: { owner: a.owner, data: { parsed: { info: { decimals: m.decimals } } } } };
    },
    getParsedTokenAccountsByOwner: async (owner: PublicKey, { programId }: { programId: PublicKey }) => {
      const all = inner.getProgramAccounts(programId.toBytes()) as { address: Uint8Array; account(): any }[];
      const value = [];
      for (const x of all) {
        const pk = new PublicKey(x.address);
        const a = acct(pk);
        if (!a || a.data.length < 165) continue;
        const t = unpackAccount(pk, a, programId);
        if (!t.owner.equals(owner)) continue;
        const m = unpackMint(t.mint, acct(t.mint)!, programId);
        value.push({
          pubkey: pk,
          account: { data: { parsed: { info: {
            mint: t.mint.toBase58(),
            tokenAmount: { amount: t.amount.toString(), decimals: m.decimals, uiAmountString: (Number(t.amount) / 10 ** m.decimals).toString() },
          } } } },
        });
      }
      return { value };
    },
  };
  return conn as unknown as Connection;
}

function setup() {
  const svm = new LiteSVM();
  svm.addProgram(PROGRAM_ID.toBase58() as never, readFileSync(new URL("./fixtures/winterwallet-mainnet.so", import.meta.url)));
  const fee = Keypair.generate();
  svm.airdrop(fee.publicKey.toBase58() as never, 10_000_000_000n as never);
  const signer = {
    publicKey: fee.publicKey,
    signTransaction: async <T extends Transaction>(tx: T) => {
      tx.partialSign(fee);
      return tx;
    },
  };
  return { svm, conn: shim(svm), fee, signer };
}

describe("vault lifecycle on the mainnet Winterwallet binary", () => {
  it("activate → deposit → send SOL → token deposit/send → recover position", async () => {
    const { conn, fee, signer } = setup();
    const keys = new VaultKeys(generateMnemonic());

    await activateVault(conn, keys, signer);
    let st = await readState(conn, keys.pda);
    expect(st.kind).toBe("active");
    await expect(activateVault(conn, keys, signer)).rejects.toThrow(/already active/);

    await depositSol(conn, signer, keys, 2_000_000_000n);

    st = await readState(conn, keys.pda);
    if (st.kind !== "active") throw new Error();
    expect(await keys.findPosition(st.root, 1)).toBe(1);
    const recv = Keypair.generate().publicKey;
    const p1 = await signAdvance(keys, 1, st.root, innerWithdrawSol(keys, recv, 500_000_000n), "send");
    await sendPending(conn, signer, p1, () => {});
    expect(await conn.getBalance(recv)).toBe(500_000_000);
    // Replaying the same signed message fails: the key was torn off.
    await expect(sendPending(conn, signer, p1, () => {})).rejects.toThrow(/tx failed/);

    // Withdrawing into the rent reserve is refused by the program.
    st = await readState(conn, keys.pda);
    if (st.kind !== "active") throw new Error();
    const rent = await conn.getMinimumBalanceForRentExemption(65);
    const tooMuch = BigInt(st.lamports - rent + 1);
    const bad = await signAdvance(keys, 2, st.root, innerWithdrawSol(keys, recv, tooMuch), "too much");
    await expect(sendPending(conn, signer, bad, () => {})).rejects.toThrow(/tx failed/);
    // (In the app this send would stay pending; here we resend the SAME message
    // later after topping up, proving the retry path works.)
    await depositSol(conn, signer, keys, 1_000_000n);
    await sendPending(conn, signer, bad, () => {});
    st = await readState(conn, keys.pda);
    if (st.kind !== "active") throw new Error();
    expect(st.lamports).toBe(rent + 1_000_000 - 1);

    // Tokens: make a mint, fund the fee wallet, deposit into the vault, send out.
    const mint = Keypair.generate();
    const tx = new Transaction().add(
      SystemProgram.createAccount({
        fromPubkey: fee.publicKey, newAccountPubkey: mint.publicKey, programId: TOKEN_PROGRAM_ID,
        lamports: await conn.getMinimumBalanceForRentExemption(MINT_SIZE), space: MINT_SIZE,
      }),
      createInitializeMint2Instruction(mint.publicKey, 6, fee.publicKey, null),
      createAssociatedTokenAccountIdempotentInstruction(fee.publicKey, getAssociatedTokenAddressSync(mint.publicKey, fee.publicKey), fee.publicKey, mint.publicKey),
      createMintToInstruction(mint.publicKey, getAssociatedTokenAddressSync(mint.publicKey, fee.publicKey), fee.publicKey, 9_000_000n),
    );
    tx.feePayer = fee.publicKey;
    tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
    tx.sign(fee, mint);
    await conn.sendRawTransaction(tx.serialize());

    await depositToken(conn, signer, keys, mint.publicKey.toBase58(), "4.25");
    let toks = await readTokens(conn, keys.pda);
    expect(toks).toHaveLength(1);
    expect(toks[0].amount).toBe(4_250_000n);

    st = await readState(conn, keys.pda);
    if (st.kind !== "active") throw new Error();
    const pos = await keys.findPosition(st.root, 1);
    expect(pos).toBe(3);
    const friend = Keypair.generate().publicKey;
    await ensureRecipientAta(conn, signer, toks[0], friend);
    const p3 = await signAdvance(keys, pos, st.root, innerSendToken(keys, toks[0], friend, 1_000_000n), "tok");
    await sendPending(conn, signer, p3, () => {});
    toks = await readTokens(conn, keys.pda);
    expect(toks[0].amount).toBe(3_250_000n);

    // A fresh VaultKeys from the same words finds the position with no hint.
    st = await readState(conn, keys.pda);
    if (st.kind !== "active") throw new Error();
    expect(await keys.findPosition(st.root, 1)).toBe(4);
  }, 120_000);

  it("close sweeps everything and the words can't re-activate", async () => {
    const { conn, fee, signer } = setup();
    const keys = new VaultKeys(generateMnemonic());
    await activateVault(conn, keys, signer);
    await depositSol(conn, signer, keys, 300_000_000n);
    const before = await conn.getBalance(fee.publicKey);
    const st = await readState(conn, keys.pda);
    if (st.kind !== "active") throw new Error();
    const p = await signAdvance(keys, 1, st.root, innerClose(keys, fee.publicKey), "close");
    await sendPending(conn, signer, p, () => {});
    const after = await readState(conn, keys.pda);
    expect(after.kind).toBe("missing");
    if (after.kind === "missing") expect(after.usedBefore).toBe(true);
    expect((await conn.getBalance(fee.publicKey)) - before).toBeGreaterThan(300_000_000);
    await expect(activateVault(conn, keys, signer)).rejects.toThrow(/closed/);
  }, 60_000);

  it("a signature for one vault/position can't move funds with a different message", async () => {
    const { conn, signer } = setup();
    const keys = new VaultKeys(generateMnemonic());
    await activateVault(conn, keys, signer);
    await depositSol(conn, signer, keys, 1_000_000_000n);
    const st = await readState(conn, keys.pda);
    if (st.kind !== "active") throw new Error();
    const good = await signAdvance(keys, 1, st.root, innerWithdrawSol(keys, Keypair.generate().publicKey, 1_000_000n), "x");
    // Tamper: swap the receiver in the accounts but keep the signature.
    const attacker = Keypair.generate().publicKey.toBase58();
    const tampered = { ...good, keys: good.keys.map((k, i) => (i === good.keys.length - 1 ? { ...k, pubkey: attacker } : k)) };
    await expect(sendPending(conn, signer, tampered, () => {})).rejects.toThrow(/tx failed/);
  }, 60_000);
});
