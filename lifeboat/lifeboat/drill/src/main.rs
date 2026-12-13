//! `qday-drill`: walks one vault through Q-Day, step by step, with real
//! Falcon-512 and ML-DSA-44 keys derived from a seed phrase and Lifeboat's
//! onchain rules deciding every step.

use lifeboat_core::{LifeboatError, broken, scheme};
use lifeboat_drill::World;
use lifeboat_sdk::{PqKeys, withdraw_data};

const SOL: u64 = 1_000_000_000;
const OWNER: [u8; 32] = [0x11; 32];
const GUARDIAN: [u8; 32] = [0x22; 32];
const ATTACKER: [u8; 32] = [0x66; 32];
const SAFE: [u8; 32] = [0xA1; 32];

fn sol(l: u64) -> String {
    format!("{:.2} SOL", l as f64 / SOL as f64)
}

fn step(n: u32, title: &str) {
    println!("\n[{n}] {title}");
}

fn ok(msg: &str) {
    println!("    PASS  {msg}");
}

fn blocked(msg: &str, e: LifeboatError) {
    println!("    BLOCKED  {msg}  ({e:?})");
}

fn sign(w: &World, k: &PqKeys, s: u8, to: &[u8; 32], lamports: u64) -> Vec<u8> {
    let until = w.slot + 150;
    let nonce = w.vault_view().nonce();
    let sig = k.sign_withdraw(s, &w.program_id, &w.vault_address, nonce, to, lamports, until);
    withdraw_data(s, lamports, until, &sig)
}

fn expect_block(r: Result<u64, LifeboatError>, msg: &str) {
    match r {
        Err(e) => blocked(msg, e),
        Ok(_) => panic!("SECURITY FAILURE: {msg} went through"),
    }
}

fn main() {
    println!("LIFEBOAT  Q-Day Drill");
    println!("Post-quantum recovery keys for Solana, tested against a simulated quantum break.");

    step(1, "One seed phrase, three post-quantum keys");
    let seed = [0x5e_u8; 64]; // stands in for the wallet's BIP-39 seed
    let keys = PqKeys::from_seed(&seed);
    let again = PqKeys::from_seed(&seed);
    assert_eq!(keys.falcon_pubkey(), again.falcon_pubkey());
    ok(&format!(
        "Falcon-512 {} B, ML-DSA-44 {} B, SLH-DSA-128s {} B public keys, re-derived identically",
        keys.falcon_pubkey().len(),
        keys.mldsa_pubkey().len(),
        keys.slh_pubkey().len()
    ));

    step(2, "Open a vault and register every backup");
    let mut w = World::new(OWNER, GUARDIAN);
    let init = keys.init_vault_data(254, &w.program_id, &w.vault_address, &OWNER, &GUARDIAN);
    w.init_vault(true, &init).unwrap();
    w.deposit(10 * SOL);
    ok("Falcon key stored (proof of possession checked onchain)");
    ok("ML-DSA-44 committed by hash, SLH-DSA-128s key stored: fixed forever");
    ok(&format!("deposited {}", sol(w.balance())));

    step(3, "Normal day: owner spends with Ed25519 + Falcon");
    let d = sign(&w, &keys, scheme::FALCON_512, &SAFE, SOL);
    w.withdraw(true, &SAFE, &d).unwrap();
    ok(&format!("sent 1 SOL, vault holds {}", sol(w.balance())));

    step(4, "Q-Day: an attacker recovers the owner's Ed25519 private key");
    let attacker = PqKeys::from_seed(&[0xbd; 64]);
    let d = sign(&w, &attacker, scheme::FALCON_512, &ATTACKER, 9 * SOL);
    expect_block(w.withdraw(true, &ATTACKER, &d), "attacker signs as owner, drain attempt");
    let reinit = attacker.init_vault_data(254, &w.program_id, &w.vault_address, &OWNER, &ATTACKER);
    match w.init_vault(true, &reinit) {
        Err(e) => blocked("attacker tries to re-register the vault with their keys", e),
        Ok(()) => panic!("SECURITY FAILURE: re-registration"),
    }
    println!("    vault still holds {}", sol(w.balance()));

    step(5, "Guardian marks Ed25519 broken: vault becomes post-quantum only");
    w.mark_broken(&GUARDIAN, broken::ED25519).unwrap();
    let d = sign(&w, &keys, scheme::FALCON_512, &SAFE, SOL);
    w.withdraw(false, &SAFE, &d).unwrap();
    ok(&format!("owner spends with Falcon alone, vault holds {}", sol(w.balance())));

    step(6, "Lattice scare: Falcon-512 is marked broken too");
    w.mark_broken(&GUARDIAN, broken::FALCON_512).unwrap();
    let forged = sign(&w, &keys, scheme::FALCON_512, &ATTACKER, 8 * SOL);
    expect_block(
        w.withdraw(true, &ATTACKER, &forged),
        "a mathematically valid Falcon signature (what a forger would make)",
    );

    step(7, "Switch to the pre-committed ML-DSA-44 key");
    match w.activate(1, Some(attacker.mldsa_pubkey())) {
        Err(e) => blocked("attacker tries to activate their own ML-DSA key", e),
        Ok(_) => panic!("SECURITY FAILURE: commitment bypass"),
    }
    let txs = w.activate_all(keys.mldsa_pubkey()).unwrap();
    ok(&format!("owner's committed ML-DSA-44 key activated in {txs} transactions, by anyone"));
    let d = sign(&w, &keys, scheme::ML_DSA_44, &SAFE, 3 * SOL);
    w.withdraw(false, &SAFE, &d).unwrap();
    ok(&format!(
        "owner recovers 3 SOL with ML-DSA-44: same vault address, no migration, vault holds {}",
        sol(w.balance())
    ));
    let d = sign(&w, &attacker, scheme::ML_DSA_44, &ATTACKER, SOL);
    expect_block(w.withdraw(true, &ATTACKER, &d), "attacker's ML-DSA signature");

    step(8, "Worst case: every lattice scheme broken");
    w.mark_broken(&GUARDIAN, broken::ML_DSA_44).unwrap();
    let d = sign(&w, &keys, scheme::ML_DSA_44, &SAFE, SOL);
    expect_block(w.withdraw(false, &SAFE, &d), "all spending pauses: funds freeze, never leak");
    let claim = lifeboat_core::sha256(&[b"recovery claim", &w.vault_address]);
    let sig = keys.sign_slh(&claim);
    assert!(lifeboat_sdk::verify_slh(w.vault_view().slh_pubkey(), &claim, &sig));
    ok("owner can still prove ownership with the hash-based SLH-DSA-128s backup (7,856 B signature)");

    println!(
        "\nResult: attacker got 0 SOL. Owner kept control through three breaks. Vault holds {}.",
        sol(w.balance())
    );
}
