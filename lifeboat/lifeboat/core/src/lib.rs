//! # Lifeboat core
//!
//! Lifeboat is a post-quantum vault for Solana with recovery keys under
//! several signature schemes and a scheme kill-switch. It follows the plan
//! the Solana Foundation published on 3 December 2026 (pre-registered
//! recovery keys across Falcon-512, ML-DSA-44 and SLH-DSA-128s, with the
//! network moving to a key the user still holds when one scheme breaks),
//! and makes it usable today as an ordinary program.
//!
//! This crate is shared by the onchain program and every client, so the
//! bytes a wallet signs are the bytes the program checks. It holds:
//!
//! - the account layouts ([`vault`] and [`status`]),
//! - the messages a post-quantum key signs ([`message`]),
//! - the rules that decide whether a spend is authorized ([`rules`]).
//!
//! ## The rules in one paragraph
//!
//! A vault is bound at creation to its owner's Ed25519 key and to three
//! post-quantum keys derived from the same seed phrase. Moving funds needs a
//! signature from the *active* post-quantum scheme, plus the owner's Ed25519
//! signature while Ed25519 is still considered safe. A status account marks
//! schemes as broken. The active scheme is the first unbroken one in the
//! order Falcon-512, then ML-DSA-44. When Ed25519 is marked broken the
//! vault becomes post-quantum only. When Falcon-512 is marked broken,
//! Falcon signatures stop counting and the pre-committed ML-DSA-44 key takes
//! over, with the same vault address and without moving funds.
//!
//! No instruction lets an Ed25519 signature alone move funds, change keys
//! or change the active scheme.
#![no_std]

pub mod ix;
pub mod message;
pub mod rules;
pub mod status;
pub mod vault;

use sha2::{Digest, Sha256};

/// Signature scheme identifiers, as they appear in instruction data.
pub mod scheme {
    /// Falcon-512 (FN-DSA family, original Falcon encoding), lattice based.
    pub const FALCON_512: u8 = 0;
    /// ML-DSA-44 (FIPS 204), lattice based.
    pub const ML_DSA_44: u8 = 1;
    /// SLH-DSA-128s (FIPS 205), hash based. Registered as a last-resort
    /// commitment; not verified onchain by this version.
    pub const SLH_DSA_128S: u8 = 2;
}

/// Bits of the status account's `broken` mask.
pub mod broken {
    pub const ED25519: u8 = 1 << 0;
    pub const FALCON_512: u8 = 1 << 1;
    pub const ML_DSA_44: u8 = 1 << 2;
    pub const SLH_DSA_128S: u8 = 1 << 3;
    /// Every bit this version knows. Others are rejected.
    pub const KNOWN: u8 = ED25519 | FALCON_512 | ML_DSA_44 | SLH_DSA_128S;
}

/// Key and signature sizes.
pub mod sizes {
    pub const ED25519_PUBKEY: usize = 32;
    pub const FALCON_PUBKEY: usize = solana_falcon512::FALCON_512_PUBKEY_LEN; // 897
    pub const FALCON_SIGNATURE: usize = solana_falcon512::FALCON_512_SIGNATURE_LEN; // 666, zero padded
    pub const FALCON_PREPARED: usize = solana_falcon512::FALCON_512_PREPARED_PUBKEY_LEN; // 1024
    pub const MLDSA_PUBKEY: usize = solana_ml_dsa::ml_dsa_44::PUBLIC_KEY_LEN; // 1312
    pub const MLDSA_SIGNATURE: usize = solana_ml_dsa::ml_dsa_44::SIGNATURE_LEN; // 2420
    pub const MLDSA_PREPARED: usize =
        solana_ml_dsa::ml_dsa_44::PreparedVerifyingKey::<false>::BYTE_LEN; // 20,544
    pub const MLDSA_POLY: usize = 1024;
    pub const MLDSA_POLYS: usize =
        solana_ml_dsa::ml_dsa_44::PreparedVerifyingKey::<false>::PUBLIC_KEY_HASH_OFFSET / MLDSA_POLY; // 20
    pub const MLDSA_KEY_HASH: usize = 64;
    pub const SLH_PUBKEY: usize = 32;
}

/// Errors, as `ProgramError::Custom` codes onchain.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum LifeboatError {
    /// Account data has the wrong length or discriminator.
    InvalidAccount = 0x1b00,
    /// The vault already exists.
    AlreadyInitialized,
    /// A key or signature has the wrong length or encoding.
    InvalidEncoding,
    /// The Falcon proof of possession at creation did not verify.
    BadProofOfPossession,
    /// The ML-DSA key does not match the commitment made at creation.
    CommitmentMismatch,
    /// The owner's Ed25519 signature is required while Ed25519 is not broken.
    MissingOwnerSignature,
    /// The signature is for a scheme that is not the active one.
    WrongScheme,
    /// The active scheme is ML-DSA-44 but its key has not been activated yet.
    MlDsaNotActivated,
    /// Every scheme this version can verify onchain is marked broken.
    NoSafeScheme,
    /// The post-quantum signature did not verify.
    BadSignature,
    /// The signed message has expired.
    Expired,
    /// The vault does not hold enough lamports above its rent reserve.
    InsufficientFunds,
    /// ML-DSA activation is already complete, or a step came out of order.
    ActivationOrder,
    /// The status account's authority did not sign.
    NotStatusAuthority,
    /// A broken mask has bits this version does not know, or tries to
    /// un-break a scheme.
    InvalidStatus,
    /// An arithmetic overflow.
    Overflow,
}

impl LifeboatError {
    pub const fn code(self) -> u32 {
        self as u32
    }
}

pub type Result<T> = core::result::Result<T, LifeboatError>;

/// SHA-256 over several parts.
pub fn sha256(parts: &[&[u8]]) -> [u8; 32] {
    let mut h = Sha256::new();
    for p in parts {
        h.update(p);
    }
    h.finalize().into()
}
