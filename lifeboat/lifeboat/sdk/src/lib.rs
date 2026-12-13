//! # Lifeboat SDK
//!
//! Post-quantum keys derived from the wallet's existing seed phrase, so a
//! user has nothing new to write down: the same 12 or 24 words that restore
//! their Solana wallet also restore their Falcon-512, ML-DSA-44 and
//! SLH-DSA-128s keys. This is the approach Anza describes for Solana's
//! native recovery keys.
//!
//! ## Derivation
//!
//! From the BIP-39 seed (64 bytes):
//!
//! ```text
//! okm(label, n) = HKDF-SHA256(salt = "LIFEBOAT/v1/pq-keys", ikm = seed, info = label, n bytes)
//!
//! ML-DSA-44     xi = okm("ml-dsa-44", 32)        -> ML-DSA.KeyGen_internal (FIPS 204, Alg. 6)
//! SLH-DSA-128s  s  = okm("slh-dsa-shake-128s", 48)
//!               -> slh_keygen_internal(SK.seed = s[0..16], SK.prf = s[16..32], PK.seed = s[32..48])  (FIPS 205)
//! Falcon-512    r  = okm("falcon-512", 48)       -> PQClean Falcon-512 keygen seeded with r
//! ```
//!
//! ML-DSA and SLH-DSA key generation from a seed are defined by their FIPS
//! standards, so they reproduce in any conforming implementation. Falcon
//! (FIPS 206) is not yet published and has no standard seed-to-key
//! function: our Falcon keys are PQClean's reference key generation fed
//! with `r` as its 48-byte seed (the bytes PQClean would otherwise read
//! from the OS). The C sources are vendored in `falcon512-c/` and the
//! mapping is pinned by test vectors.

use lifeboat_core::message::{init_message, mldsa_commitment, withdraw_message};
use lifeboat_core::sizes::*;
use ml_dsa::{MlDsa44, SigningKey as MlDsaSigningKey, signature::Keypair};
use rand_core::{OsRng, RngCore};
use slh_dsa::{Shake128s, SigningKey as SlhSigningKey};

pub use lifeboat_core;

const SALT: &[u8] = b"LIFEBOAT/v1/pq-keys";

fn okm(seed: &[u8], label: &[u8], out: &mut [u8]) {
    hkdf::Hkdf::<sha2::Sha256>::new(Some(SALT), seed)
        .expand(label, out)
        .expect("HKDF output length is within limits");
}

const FALCON_SECRET: usize = 1281;

unsafe extern "C" {
    fn lifeboat_falcon512_keypair(seed: *const u8, pk: *mut u8, sk: *mut u8) -> i32;
    fn lifeboat_falcon512_sign(
        sig: *mut u8,
        m: *const u8,
        mlen: usize,
        sk: *const u8,
        nonce: *const u8,
        seed: *const u8,
    ) -> i32;
}

/// A user's post-quantum keys.
pub struct PqKeys {
    falcon_secret: Vec<u8>,
    falcon_public: [u8; FALCON_PUBKEY],
    mldsa: MlDsaSigningKey<MlDsa44>,
    mldsa_public: Vec<u8>,
    slh: SlhSigningKey<Shake128s>,
    slh_public: [u8; SLH_PUBKEY],
}

impl PqKeys {
    /// Derive all three keys from a wallet seed (the 64-byte BIP-39 seed;
    /// any secret of at least 32 bytes works).
    pub fn from_seed(seed: &[u8]) -> Self {
        assert!(seed.len() >= 32, "seed must be at least 32 bytes");

        // Falcon-512
        let mut r = [0u8; 48];
        okm(seed, b"falcon-512", &mut r);
        let mut sk = vec![0u8; FALCON_SECRET];
        let mut vk = [0u8; FALCON_PUBKEY];
        // SAFETY: buffers have the sizes the C function writes.
        let rc = unsafe { lifeboat_falcon512_keypair(r.as_ptr(), vk.as_mut_ptr(), sk.as_mut_ptr()) };
        assert_eq!(rc, 0, "Falcon-512 key generation failed");

        // ML-DSA-44
        let mut xi = [0u8; 32];
        okm(seed, b"ml-dsa-44", &mut xi);
        let mldsa = MlDsaSigningKey::<MlDsa44>::from_seed(&xi.into());
        let mldsa_public = mldsa.verifying_key().encode().to_vec();
        assert_eq!(mldsa_public.len(), MLDSA_PUBKEY);

        // SLH-DSA-SHAKE-128s
        let mut s = [0u8; 48];
        okm(seed, b"slh-dsa-shake-128s", &mut s);
        let slh = SlhSigningKey::<Shake128s>::slh_keygen_internal(&s[0..16], &s[16..32], &s[32..48]);
        let slh_vk: &slh_dsa::VerifyingKey<Shake128s> = slh.as_ref();
        let slh_public: [u8; SLH_PUBKEY] = slh_vk.to_bytes().as_slice().try_into().unwrap();

        Self {
            falcon_secret: sk,
            falcon_public: vk,
            mldsa,
            mldsa_public,
            slh,
            slh_public,
        }
    }

    pub fn falcon_pubkey(&self) -> &[u8; FALCON_PUBKEY] {
        &self.falcon_public
    }
    pub fn mldsa_pubkey(&self) -> &[u8] {
        &self.mldsa_public
    }
    pub fn mldsa_commitment(&self) -> [u8; 32] {
        mldsa_commitment(&self.mldsa_public)
    }
    pub fn slh_pubkey(&self) -> &[u8; SLH_PUBKEY] {
        &self.slh_public
    }

    /// Falcon-512 signature in the original Falcon compressed encoding
    /// (header 0x39), zero padded to 666 bytes as the onchain verifier
    /// expects. Fresh OS randomness for the nonce and sampler each time.
    pub fn sign_falcon(&self, message: &[u8]) -> [u8; FALCON_SIGNATURE] {
        let mut out = [0u8; FALCON_SIGNATURE];
        loop {
            let mut nonce = [0u8; 40];
            let mut sampler = [0u8; 48];
            OsRng.fill_bytes(&mut nonce);
            OsRng.fill_bytes(&mut sampler);
            // SAFETY: buffers have the sizes the C function reads and writes.
            let rc = unsafe {
                lifeboat_falcon512_sign(
                    out.as_mut_ptr(),
                    message.as_ptr(),
                    message.len(),
                    self.falcon_secret.as_ptr(),
                    nonce.as_ptr(),
                    sampler.as_ptr(),
                )
            };
            match rc {
                0 => return out,
                1 => continue, // did not fit the padded size: retry
                _ => panic!("Falcon-512 signing failed"),
            }
        }
    }

    /// ML-DSA-44 signature, FIPS 204 pure mode, empty context, hedged
    /// deterministic variant.
    pub fn sign_mldsa(&self, message: &[u8]) -> Vec<u8> {
        self.mldsa
            .expanded_key()
            .sign_deterministic(message, b"")
            .expect("empty context")
            .encode()
            .to_vec()
    }

    /// SLH-DSA-SHAKE-128s signature (FIPS 205, pure, empty context). Not
    /// verified onchain by this version; used for offchain proofs.
    pub fn sign_slh(&self, message: &[u8]) -> Vec<u8> {
        self.slh
            .try_sign_with_context(message, b"", None)
            .expect("empty context")
            .to_bytes()
            .to_vec()
    }

    /// The Falcon proof of possession for `InitVault`.
    pub fn sign_init(
        &self,
        program_id: &[u8; 32],
        vault: &[u8; 32],
        owner: &[u8; 32],
        status_authority: &[u8; 32],
    ) -> [u8; FALCON_SIGNATURE] {
        let m = init_message(
            program_id,
            vault,
            owner,
            &self.falcon_public,
            &self.mldsa_commitment(),
            &self.slh_public,
            status_authority,
        );
        self.sign_falcon(&m)
    }

    /// A withdrawal signature with the given scheme.
    #[allow(clippy::too_many_arguments)]
    pub fn sign_withdraw(
        &self,
        scheme: u8,
        program_id: &[u8; 32],
        vault: &[u8; 32],
        nonce: u64,
        recipient: &[u8; 32],
        lamports: u64,
        valid_until_slot: u64,
    ) -> Vec<u8> {
        let m = withdraw_message(
            program_id,
            vault,
            nonce,
            scheme,
            recipient,
            lamports,
            valid_until_slot,
        );
        match scheme {
            lifeboat_core::scheme::FALCON_512 => self.sign_falcon(&m).to_vec(),
            lifeboat_core::scheme::ML_DSA_44 => self.sign_mldsa(&m),
            _ => panic!("scheme {scheme} cannot sign withdrawals onchain"),
        }
    }

    /// Instruction data for `InitVault`.
    pub fn init_vault_data(
        &self,
        bump: u8,
        program_id: &[u8; 32],
        vault: &[u8; 32],
        owner: &[u8; 32],
        status_authority: &[u8; 32],
    ) -> Vec<u8> {
        let pop = self.sign_init(program_id, vault, owner, status_authority);
        let commit = self.mldsa_commitment();
        lifeboat_core::ix::encode_init_vault(&lifeboat_core::ix::InitVault {
            bump,
            falcon_pubkey: &self.falcon_public,
            mldsa_commitment: &commit,
            slh_pubkey: &self.slh_public,
            status_authority,
            pop_signature: &pop,
        })
        .to_vec()
    }
}

/// Instruction data for `Withdraw`.
pub fn withdraw_data(scheme: u8, lamports: u64, valid_until_slot: u64, signature: &[u8]) -> Vec<u8> {
    let mut d = lifeboat_core::ix::encode_withdraw_header(scheme, lamports, valid_until_slot).to_vec();
    d.extend_from_slice(signature);
    d
}

/// Instruction data for `ActivateMlDsa`. Pass the public key on the first
/// step only.
pub fn activate_data(steps: u8, pubkey: Option<&[u8]>) -> Vec<u8> {
    let mut d = vec![lifeboat_core::ix::ACTIVATE_MLDSA, steps];
    if let Some(pk) = pubkey {
        d.extend_from_slice(pk);
    }
    d
}

/// Verify an SLH-DSA-SHAKE-128s signature offchain.
pub fn verify_slh(pubkey: &[u8; SLH_PUBKEY], message: &[u8], signature: &[u8]) -> bool {
    let Ok(vk) = slh_dsa::VerifyingKey::<Shake128s>::try_from(&pubkey[..]) else {
        return false;
    };
    let Ok(sig) = slh_dsa::Signature::<Shake128s>::try_from(signature) else {
        return false;
    };
    vk.try_verify_with_context(message, b"", &sig).is_ok()
}
