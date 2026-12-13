//! The Q-Day drill as tests, plus the attacks around it.

use lifeboat_core::{LifeboatError as E, broken, scheme, sizes};
use lifeboat_drill::World;
use lifeboat_sdk::{PqKeys, withdraw_data};

const OWNER: [u8; 32] = [0x11; 32];
const GUARDIAN: [u8; 32] = [0x22; 32];
const ATTACKER: [u8; 32] = [0x66; 32];
const ALICE: [u8; 32] = [0xA1; 32];
const SOL: u64 = 1_000_000_000;

fn owner_keys() -> PqKeys {
    PqKeys::from_seed(&[0x5e; 64])
}
fn attacker_keys() -> PqKeys {
    PqKeys::from_seed(&[0xbd; 64])
}

fn world_with_vault(keys: &PqKeys) -> World {
    let mut w = World::new(OWNER, GUARDIAN);
    let data = keys.init_vault_data(254, &w.program_id, &w.vault_address, &OWNER, &GUARDIAN);
    w.init_vault(true, &data).unwrap();
    w.deposit(10 * SOL);
    w
}

fn signed_withdraw(w: &World, k: &PqKeys, scheme_id: u8, to: &[u8; 32], lamports: u64) -> Vec<u8> {
    let valid_until = w.slot + 150;
    let nonce = w.vault_view().nonce();
    let sig = k.sign_withdraw(scheme_id, &w.program_id, &w.vault_address, nonce, to, lamports, valid_until);
    withdraw_data(scheme_id, lamports, valid_until, &sig)
}

#[test]
fn owner_spends_with_ed25519_plus_falcon() {
    let k = owner_keys();
    let mut w = world_with_vault(&k);
    let d = signed_withdraw(&w, &k, scheme::FALCON_512, &ALICE, SOL);
    assert_eq!(w.withdraw(true, &ALICE, &d), Ok(SOL));
    assert_eq!(w.vault_view().nonce(), 1);
}

#[test]
fn falcon_alone_is_not_enough_while_ed25519_is_safe() {
    let k = owner_keys();
    let mut w = world_with_vault(&k);
    let d = signed_withdraw(&w, &k, scheme::FALCON_512, &ALICE, SOL);
    assert_eq!(w.withdraw(false, &ALICE, &d), Err(E::MissingOwnerSignature));
}

#[test]
fn stolen_ed25519_key_cannot_drain() {
    let k = owner_keys();
    let mut w = world_with_vault(&k);
    // The attacker signs as the owner (Ed25519 broken in practice) but holds
    // only their own post-quantum keys.
    let a = attacker_keys();
    let d = signed_withdraw(&w, &a, scheme::FALCON_512, &ATTACKER, 9 * SOL);
    assert_eq!(w.withdraw(true, &ATTACKER, &d), Err(E::BadSignature));
    // Garbage and empty signatures fail too.
    let junk = withdraw_data(scheme::FALCON_512, 9 * SOL, w.slot + 10, &[0u8; 666]);
    assert_eq!(w.withdraw(true, &ATTACKER, &junk), Err(E::BadSignature));
    let short = withdraw_data(scheme::FALCON_512, 9 * SOL, w.slot + 10, &[]);
    assert_eq!(w.withdraw(true, &ATTACKER, &short), Err(E::InvalidEncoding));
    // Nor can they re-register keys: the vault exists and its keys are fixed.
    let reinit = a.init_vault_data(254, &w.program_id, &w.vault_address, &OWNER, &ATTACKER);
    assert_eq!(w.init_vault(true, &reinit), Err(E::AlreadyInitialized));
    // Nor swap in their own ML-DSA key.
    assert_eq!(w.activate(1, Some(a.mldsa_pubkey())), Err(E::CommitmentMismatch));
    assert_eq!(w.balance(), 10 * SOL);
}

#[test]
fn signatures_bind_recipient_amount_and_nonce() {
    let k = owner_keys();
    let mut w = world_with_vault(&k);
    let d = signed_withdraw(&w, &k, scheme::FALCON_512, &ALICE, SOL);
    // Redirected to the attacker.
    assert_eq!(w.withdraw(true, &ATTACKER, &d), Err(E::BadSignature));
    // Amount changed in transit.
    let mut bigger = d.clone();
    bigger[2..10].copy_from_slice(&(5 * SOL).to_le_bytes());
    assert_eq!(w.withdraw(true, &ALICE, &bigger), Err(E::BadSignature));
    // Lands once, then replay fails (nonce moved).
    assert_eq!(w.withdraw(true, &ALICE, &d), Ok(SOL));
    assert_eq!(w.withdraw(true, &ALICE, &d), Err(E::BadSignature));
}

#[test]
fn expired_signatures_fail() {
    let k = owner_keys();
    let mut w = world_with_vault(&k);
    let d = signed_withdraw(&w, &k, scheme::FALCON_512, &ALICE, SOL);
    w.slot += 151;
    assert_eq!(w.withdraw(true, &ALICE, &d), Err(E::Expired));
}

#[test]
fn rent_reserve_stays() {
    let k = owner_keys();
    let mut w = world_with_vault(&k);
    let d = signed_withdraw(&w, &k, scheme::FALCON_512, &ALICE, 10 * SOL + 1);
    assert_eq!(w.withdraw(true, &ALICE, &d), Err(E::InsufficientFunds));
}

#[test]
fn creation_needs_a_real_falcon_proof() {
    let k = owner_keys();
    let mut w = World::new(OWNER, GUARDIAN);
    let mut data = k.init_vault_data(254, &w.program_id, &w.vault_address, &OWNER, &GUARDIAN);
    // Claim a different status authority than the one signed.
    let off = 1 + 1 + sizes::FALCON_PUBKEY + 32 + 32;
    data[off] ^= 1;
    assert_eq!(w.init_vault(true, &data), Err(E::BadProofOfPossession));
    // And the owner must sign.
    let data = k.init_vault_data(254, &w.program_id, &w.vault_address, &OWNER, &GUARDIAN);
    assert_eq!(w.init_vault(false, &data), Err(E::MissingOwnerSignature));
}

#[test]
fn ed25519_broken_makes_the_vault_post_quantum_only() {
    let k = owner_keys();
    let mut w = world_with_vault(&k);
    w.mark_broken(&GUARDIAN, broken::ED25519).unwrap();
    // Owner no longer needs (or trusts) Ed25519: Falcon alone, any fee payer.
    let d = signed_withdraw(&w, &k, scheme::FALCON_512, &ALICE, SOL);
    assert_eq!(w.withdraw(false, &ALICE, &d), Ok(SOL));
    // The attacker with the Ed25519 key still gets nothing.
    let a = attacker_keys();
    let d = signed_withdraw(&w, &a, scheme::FALCON_512, &ATTACKER, SOL);
    assert_eq!(w.withdraw(true, &ATTACKER, &d), Err(E::BadSignature));
}

#[test]
fn falcon_broken_switches_to_mldsa_without_moving_funds() {
    let k = owner_keys();
    let mut w = world_with_vault(&k);
    let address_before = w.vault_address;
    w.mark_broken(&GUARDIAN, broken::ED25519 | broken::FALCON_512).unwrap();

    // Even a perfectly valid Falcon signature (what a forger would produce)
    // is rejected now.
    let d = signed_withdraw(&w, &k, scheme::FALCON_512, &ATTACKER, SOL);
    assert_eq!(w.withdraw(true, &ATTACKER, &d), Err(E::MlDsaNotActivated));

    // Anyone activates the committed ML-DSA key; only that key is accepted.
    let txs = w.activate_all(k.mldsa_pubkey()).unwrap();
    assert!(txs <= 3, "activation took {txs} instructions");
    let d = signed_withdraw(&w, &k, scheme::FALCON_512, &ATTACKER, SOL);
    assert_eq!(w.withdraw(true, &ATTACKER, &d), Err(E::WrongScheme));

    // The owner recovers with ML-DSA, same vault address, same funds.
    let d = signed_withdraw(&w, &k, scheme::ML_DSA_44, &ALICE, 4 * SOL);
    assert_eq!(w.withdraw(false, &ALICE, &d), Ok(4 * SOL));
    assert_eq!(w.vault_address, address_before);
    assert_eq!(w.balance(), 6 * SOL);

    // An attacker's ML-DSA signature fails.
    let a = attacker_keys();
    let d = signed_withdraw(&w, &a, scheme::ML_DSA_44, &ATTACKER, SOL);
    assert_eq!(w.withdraw(true, &ATTACKER, &d), Err(E::BadSignature));
}

#[test]
fn activation_is_harmless_before_any_break() {
    let k = owner_keys();
    let mut w = world_with_vault(&k);
    w.activate_all(k.mldsa_pubkey()).unwrap();
    // Falcon is still the active scheme; ML-DSA is not accepted yet.
    let d = signed_withdraw(&w, &k, scheme::ML_DSA_44, &ALICE, SOL);
    assert_eq!(w.withdraw(true, &ALICE, &d), Err(E::WrongScheme));
    let d = signed_withdraw(&w, &k, scheme::FALCON_512, &ALICE, SOL);
    assert_eq!(w.withdraw(true, &ALICE, &d), Ok(SOL));
    // Activation again is refused.
    assert_eq!(w.activate(1, None), Err(E::ActivationOrder));
}

#[test]
fn breaks_are_one_way_and_only_from_the_chosen_authority() {
    let k = owner_keys();
    let mut w = world_with_vault(&k);
    assert_eq!(w.mark_broken(&ATTACKER, broken::FALCON_512), Err(E::NotStatusAuthority));
    assert_eq!(w.mark_broken(&GUARDIAN, 0x80), Err(E::InvalidStatus));
    assert_eq!(w.mark_broken(&GUARDIAN, broken::FALCON_512), Ok(broken::FALCON_512));
    // Nothing un-breaks: marking another bit keeps Falcon broken.
    assert_eq!(
        w.mark_broken(&GUARDIAN, broken::ED25519),
        Ok(broken::FALCON_512 | broken::ED25519)
    );
}

#[test]
fn every_lattice_scheme_broken_freezes_rather_than_leaks() {
    let k = owner_keys();
    let mut w = world_with_vault(&k);
    w.activate_all(k.mldsa_pubkey()).unwrap();
    w.mark_broken(&GUARDIAN, broken::KNOWN).unwrap();
    for s in [scheme::FALCON_512, scheme::ML_DSA_44] {
        let d = signed_withdraw(&w, &k, s, &ALICE, SOL);
        assert_eq!(w.withdraw(true, &ALICE, &d), Err(E::NoSafeScheme));
    }
    assert_eq!(w.balance(), 10 * SOL);
}

#[test]
fn slh_dsa_backup_is_bound_and_verifiable_offchain() {
    let k = owner_keys();
    let w = world_with_vault(&k);
    assert_eq!(w.vault_view().slh_pubkey(), k.slh_pubkey());
    let msg = lifeboat_core::sha256(&[b"recovery claim", &w.vault_address]);
    let sig = k.sign_slh(&msg);
    assert!(lifeboat_sdk::verify_slh(w.vault_view().slh_pubkey(), &msg, &sig));
}
