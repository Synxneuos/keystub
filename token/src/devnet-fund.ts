// DEVNET ONLY: makes the test wallets (keys/*.json) and funds them from the devnet funder wallet.
//   DEVNET_FUNDER=<path to funder keypair json> npm run devnet:fund
import fs from "fs";
import { Keypair, SystemProgram, Transaction, sendAndConfirmTransaction, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { connection, CLUSTER, saveKp, loadKp } from "./config";
if (CLUSTER !== "devnet") throw new Error("devnet only");
const want: Record<string, number> = { bot: 0.4, treasury: 0, trader1: 0.5, trader2: 0.5, trader3: 0.5 };
(async () => {
  const f = process.env.DEVNET_FUNDER; if (!f) throw new Error("set DEVNET_FUNDER to the funder keypair file");
  const funder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f, "utf8"))));
  for (const [name, amt] of Object.entries(want)) {
    let kp: Keypair; try { kp = loadKp(name); } catch { kp = Keypair.generate(); saveKp(name, kp); }
    const have = await connection.getBalance(kp.publicKey); const need = Math.round(amt * LAMPORTS_PER_SOL) - have;
    if (need > 10_000_000) await sendAndConfirmTransaction(connection, new Transaction().add(SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: kp.publicKey, lamports: need })), [funder]);
    console.log(name.padEnd(9), kp.publicKey.toBase58(), ((await connection.getBalance(kp.publicKey)) / 1e9).toFixed(4), "SOL");
  }
  console.log("funder left", ((await connection.getBalance(funder.publicKey)) / 1e9).toFixed(4));
})().catch((e) => { console.error(e.message || e); process.exit(1); });
