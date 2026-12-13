//! The keys and signatures this SDK makes must be exactly what the onchain
//! verifiers accept: Blueshift's solana-falcon512 and solana-ml-dsa, the
//! crates the Lifeboat program links.

use lifeboat_sdk::PqKeys;
use solana_falcon512::{Falcon512Pubkey, Falcon512Signature};
use solana_ml_dsa::ml_dsa_44::{Signature, VerifyingKey};

const SEED_A: [u8; 64] = [7u8; 64];
const SEED_B: [u8; 64] = [9u8; 64];

#[test]
fn same_seed_same_keys_different_seed_different_keys() {
    let a1 = PqKeys::from_seed(&SEED_A);
    let a2 = PqKeys::from_seed(&SEED_A);
    let b = PqKeys::from_seed(&SEED_B);
    assert_eq!(a1.falcon_pubkey(), a2.falcon_pubkey());
    assert_eq!(a1.mldsa_pubkey(), a2.mldsa_pubkey());
    assert_eq!(a1.slh_pubkey(), a2.slh_pubkey());
    assert_ne!(a1.falcon_pubkey(), b.falcon_pubkey());
    assert_ne!(a1.mldsa_pubkey(), b.mldsa_pubkey());
    assert_ne!(a1.slh_pubkey(), b.slh_pubkey());
}

#[test]
fn falcon_signatures_verify_onchain_verifier() {
    let k = PqKeys::from_seed(&SEED_A);
    let pk = Falcon512Pubkey::<false>::try_from(&k.falcon_pubkey()[..]).unwrap();
    let prepared = pk.try_prepare_pubkey().unwrap();
    for i in 0..50u32 {
        let msg = lifeboat_core::sha256(&[b"falcon", &i.to_le_bytes()]);
        let sig = k.sign_falcon(&msg);
        let s = Falcon512Signature::try_from(&sig[..]).unwrap();
        assert!(s.verify(&msg, &pk), "raw verify, message {i}");
        assert!(s.verify_with_prepared(&msg, &prepared), "prepared verify, message {i}");
        let mut other = msg;
        other[0] ^= 1;
        assert!(!s.verify_with_prepared(&other, &prepared));
    }
    // Another seed's key rejects it.
    let b = PqKeys::from_seed(&SEED_B);
    let pkb = Falcon512Pubkey::<false>::try_from(&b.falcon_pubkey()[..]).unwrap();
    let msg = [1u8; 32];
    let s = Falcon512Signature::try_from(&k.sign_falcon(&msg)[..]).unwrap();
    assert!(!s.verify(&msg, &pkb));
}

#[test]
fn mldsa_signatures_verify_onchain_verifier() {
    let k = PqKeys::from_seed(&SEED_A);
    let vk = VerifyingKey::<false>::ref_from_bytes(k.mldsa_pubkey()).unwrap();
    let prepared = vk.prepare();
    for i in 0..10u32 {
        let msg = lifeboat_core::sha256(&[b"mldsa", &i.to_le_bytes()]);
        let sig = k.sign_mldsa(&msg);
        let s = Signature::ref_from_bytes(&sig).unwrap();
        assert!(vk.verify(&msg, s).is_ok(), "raw verify, message {i}");
        assert!(prepared.verify(&msg, s).is_ok(), "prepared verify, message {i}");
        let mut other = msg;
        other[31] ^= 0x80;
        assert!(prepared.verify(&other, s).is_err());
    }
}

#[test]
fn slh_signatures_verify() {
    let k = PqKeys::from_seed(&SEED_A);
    let msg = [3u8; 32];
    let sig = k.sign_slh(&msg);
    assert_eq!(sig.len(), 7_856);
    assert!(lifeboat_sdk::verify_slh(k.slh_pubkey(), &msg, &sig));
    assert!(!lifeboat_sdk::verify_slh(k.slh_pubkey(), &[4u8; 32], &sig));
}

/// Pinned vectors: if a dependency update ever changes how a seed maps to
/// keys, this fails before any user's backup stops matching.
#[test]
fn pinned_key_fingerprints() {
    let k = PqKeys::from_seed(&SEED_A);
    let fp = |b: &[u8]| {
        lifeboat_core::sha256(&[b])[..8]
            .iter()
            .map(|x| format!("{x:02x}"))
            .collect::<String>()
    };
    let got = format!(
        "falcon={} mldsa={} slh={}",
        fp(k.falcon_pubkey()),
        fp(k.mldsa_pubkey()),
        fp(k.slh_pubkey())
    );
    assert_eq!(got, PINNED);
}

const PINNED: &str = "falcon=f3b107db36d44b29 mldsa=61a91aa77748eb8c slh=67950a2ecd701d1d";

/// ML-DSA-44 key generation from the seed matches an independent FIPS 204
/// implementation (the `fips204` crate), so the derivation is not tied to
/// one library.
#[test]
fn mldsa_keygen_matches_independent_fips204() {
    use fips204::ml_dsa_44;
    use fips204::traits::{KeyGen, SerDes};
    // Recompute xi exactly as the SDK does.
    let mut xi = [0u8; 32];
    hkdf::Hkdf::<sha2::Sha256>::new(Some(b"LIFEBOAT/v1/pq-keys"), &SEED_A)
        .expand(b"ml-dsa-44", &mut xi)
        .unwrap();
    let (pk, _sk) = ml_dsa_44::KG::keygen_from_seed(&xi);
    let k = PqKeys::from_seed(&SEED_A);
    assert_eq!(pk.into_bytes().as_slice(), k.mldsa_pubkey());
}
