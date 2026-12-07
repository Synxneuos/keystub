// Launch the token on pump.fun. The bot is the creator (it collects the creator fee). No dev buy: create only.
//   npm run launch -- --name "Keystub" --symbol STUB                -> dry run (simulates, sends nothing)
//   npm run launch -- --name "Keystub" --symbol STUB --send         -> launches
// Option: --uri <metadata json url> (default TOKEN_URI in .env). The JSON holds name, symbol, description, image, links.
import { Keypair } from "@solana/web3.js";
import { PUMP_SDK, bondingCurvePda } from "@pump-fun/pump-sdk";
import { connection, CLUSTER, bot, saveKp, state, writeJson } from "./config";
import { signIxs, sol } from "./util";

const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : ""; };

(async () => {
  const send = process.argv.includes("--send");
  const name = arg("--name"), symbol = arg("--symbol").replace(/^\$/, "").toUpperCase();
  const uri = arg("--uri") || process.env.TOKEN_URI || (CLUSTER === "devnet" ? "https://keystub.app/token.json" : "");
  if (!name || name.length > 32 || !/^[A-Z0-9]{1,10}$/.test(symbol) || !/^https:\/\//.test(uri))
    throw new Error('usage: --name "Keystub" --symbol STUB [--uri https://.../token.json] [--send]   (name max 32, symbol max 10)');
  const st = state();
  if (st.mint) throw new Error(`already launched: ${st.mint} (data/${CLUSTER}/state.json)`);
  if (CLUSTER === "mainnet") { const r = await fetch(uri).catch(() => null); if (!r?.ok) throw new Error(`metadata ${uri} is not reachable`); }

  const b = bot(); const mint = Keypair.generate();
  console.log(`[launch] ${CLUSTER} ${send ? "SEND" : "dry run"}\n  ${name} $${symbol}  mint ${mint.publicKey.toBase58()}\n  metadata ${uri}\n  creator (bot) ${b.publicKey.toBase58()}  ${sol(await connection.getBalance(b.publicKey))} SOL\n  dev buy: none`);
  const ix = await PUMP_SDK.createV2Instruction({ mint: mint.publicKey, name, symbol, uri, creator: b.publicKey, user: b.publicKey, mayhemMode: false });
  const t = await signIxs([ix], [b, mint], 300_000);
  const sim = await connection.simulateTransaction(t.tx, { sigVerify: true, commitment: "confirmed" });
  if (sim.value.err) { console.log((sim.value.logs || []).slice(-12).join("\n")); throw new Error("simulation failed: " + JSON.stringify(sim.value.err)); }
  console.log(`  simulation OK (${sim.value.unitsConsumed} CU, ${t.tx.serialize().length} bytes)`);
  if (!send) { console.log("\nDry run: nothing sent. Add --send to launch."); return; }

  saveKp("mint-" + mint.publicKey.toBase58(), mint);
  await connection.sendRawTransaction(t.tx.serialize(), { maxRetries: 5 });
  const c = await connection.confirmTransaction({ signature: t.sig, blockhash: t.blockhash, lastValidBlockHeight: t.lastValidBlockHeight }, "confirmed");
  if (c.value.err) throw new Error("launch failed on-chain: " + JSON.stringify(c.value.err));
  writeJson("state.json", { mint: mint.publicKey.toBase58(), name, symbol, launchTx: t.sig, launchedAt: Date.now() });
  console.log(`  LAUNCHED ${mint.publicKey.toBase58()}  curve ${bondingCurvePda(mint.publicKey).toBase58()}  tx ${t.sig}`);
  console.log(`  https://pump.fun/coin/${mint.publicKey.toBase58()}`);
})().catch((e) => { console.error("[launch]", e.message || e); process.exit(1); });
