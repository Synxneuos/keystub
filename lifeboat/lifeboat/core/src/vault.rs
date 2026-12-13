//! The vault account.
//!
//! A program-owned PDA, seeds `["vault", owner_ed25519]`. It holds the
//! vault's lamports itself, so funds and keys live in one account.
//!
//! ```text
//! offset  size    field
//! 0       8       discriminator "LIFEBOAT"
//! 8       1       version (1)
//! 9       1       bump
//! 10      1       ml-dsa state: 0 committed only, 1 public key uploaded, 2 ready
//! 11      1       ml-dsa polynomials prepared so far (0..=20)
//! 12      4       reserved
//! 16      32      owner Ed25519 public key
//! 48      8       nonce, little endian
//! 56      32      ML-DSA-44 public key commitment
//! 88      32      SLH-DSA-128s public key (last-resort backup, 32 bytes)
//! 120     32      status authority this vault follows
//! 152     1024    Falcon-512 public key, prepared (NTT form)
//! 1176    -       end of the base account
//! 1176    1312    ML-DSA-44 public key        } appended when ML-DSA
//! 2488    20544   ML-DSA-44 prepared key      } is activated
//! 23032   -       end of a fully activated account
//! ```
//!
//! The base account is small (about 1.2 KB of rent). The 21,856 bytes of
//! ML-DSA material are only paid for if Falcon-512 is ever marked broken,
//! and anyone can pay for and send the activation: the commitment fixes
//! which key it must be.

use crate::sizes::*;
use crate::{LifeboatError, Result};

pub const DISCRIMINATOR: [u8; 8] = *b"LIFEBOAT";
pub const VERSION: u8 = 1;

pub const OFF_VERSION: usize = 8;
pub const OFF_BUMP: usize = 9;
pub const OFF_MLDSA_STATE: usize = 10;
pub const OFF_MLDSA_POLYS: usize = 11;
pub const OFF_OWNER: usize = 16;
pub const OFF_NONCE: usize = 48;
pub const OFF_MLDSA_COMMIT: usize = 56;
pub const OFF_SLH_PUBKEY: usize = 88;
pub const OFF_STATUS_AUTHORITY: usize = 120;
pub const OFF_FALCON: usize = 152;
pub const BASE_LEN: usize = OFF_FALCON + FALCON_PREPARED; // 1176

pub const OFF_MLDSA_PUBKEY: usize = BASE_LEN;
pub const OFF_MLDSA_PREPARED: usize = OFF_MLDSA_PUBKEY + MLDSA_PUBKEY; // 2488
pub const FULL_LEN: usize = OFF_MLDSA_PREPARED + MLDSA_PREPARED; // 23032

pub const MLDSA_COMMITTED: u8 = 0;
pub const MLDSA_UPLOADED: u8 = 1;
pub const MLDSA_READY: u8 = 2;

pub const SEED: &[u8] = b"vault";

// The prepared keys are read in place: Falcon's as u16, ML-DSA's as u32.
// Account data starts 8-byte aligned, so these offsets keep that.
const _: () = assert!(OFF_FALCON.is_multiple_of(8));
const _: () = assert!(OFF_MLDSA_PREPARED.is_multiple_of(8));
const _: () = assert!(MLDSA_POLYS == 20);

/// Read-only view of vault data.
pub struct Vault<'a>(&'a [u8]);

impl<'a> Vault<'a> {
    pub fn load(data: &'a [u8]) -> Result<Self> {
        if data.len() < BASE_LEN || data[..8] != DISCRIMINATOR || data[OFF_VERSION] != VERSION {
            return Err(LifeboatError::InvalidAccount);
        }
        let state = data[OFF_MLDSA_STATE];
        let expected = match state {
            MLDSA_COMMITTED => BASE_LEN,
            MLDSA_UPLOADED => {
                let polys = data[OFF_MLDSA_POLYS] as usize;
                if polys > MLDSA_POLYS {
                    return Err(LifeboatError::InvalidAccount);
                }
                OFF_MLDSA_PREPARED + polys * MLDSA_POLY
            }
            MLDSA_READY => FULL_LEN,
            _ => return Err(LifeboatError::InvalidAccount),
        };
        if data.len() != expected {
            return Err(LifeboatError::InvalidAccount);
        }
        Ok(Self(data))
    }

    pub fn bump(&self) -> u8 {
        self.0[OFF_BUMP]
    }
    pub fn owner(&self) -> &'a [u8; 32] {
        self.0[OFF_OWNER..OFF_OWNER + 32].try_into().unwrap()
    }
    pub fn nonce(&self) -> u64 {
        u64::from_le_bytes(self.0[OFF_NONCE..OFF_NONCE + 8].try_into().unwrap())
    }
    pub fn mldsa_commitment(&self) -> &'a [u8; 32] {
        self.0[OFF_MLDSA_COMMIT..OFF_MLDSA_COMMIT + 32].try_into().unwrap()
    }
    pub fn slh_pubkey(&self) -> &'a [u8; 32] {
        self.0[OFF_SLH_PUBKEY..OFF_SLH_PUBKEY + 32].try_into().unwrap()
    }
    /// The authority whose status account (`["status", authority]`) this
    /// vault follows for broken schemes. Chosen at creation, fixed after.
    pub fn status_authority(&self) -> &'a [u8; 32] {
        self.0[OFF_STATUS_AUTHORITY..OFF_STATUS_AUTHORITY + 32].try_into().unwrap()
    }
    pub fn falcon_prepared(&self) -> &'a [u8] {
        &self.0[OFF_FALCON..OFF_FALCON + FALCON_PREPARED]
    }
    pub fn mldsa_state(&self) -> u8 {
        self.0[OFF_MLDSA_STATE]
    }
    pub fn mldsa_polys(&self) -> usize {
        self.0[OFF_MLDSA_POLYS] as usize
    }
    pub fn mldsa_ready(&self) -> bool {
        self.mldsa_state() == MLDSA_READY
    }
    pub fn mldsa_pubkey(&self) -> Option<&'a [u8]> {
        (self.mldsa_state() != MLDSA_COMMITTED)
            .then(|| &self.0[OFF_MLDSA_PUBKEY..OFF_MLDSA_PUBKEY + MLDSA_PUBKEY])
    }
    pub fn mldsa_prepared(&self) -> Option<&'a [u8]> {
        self.mldsa_ready()
            .then(|| &self.0[OFF_MLDSA_PREPARED..OFF_MLDSA_PREPARED + MLDSA_PREPARED])
    }

    /// The account length after the next ML-DSA activation step, or `None`
    /// when activation is complete. The program grows the account to this
    /// length (each step stays under the runtime's 10 KiB growth limit)
    /// before running the step.
    pub fn next_activation_len(&self) -> Option<usize> {
        match self.mldsa_state() {
            MLDSA_COMMITTED => Some(OFF_MLDSA_PREPARED),
            MLDSA_UPLOADED if self.mldsa_polys() < MLDSA_POLYS => Some(self.0.len() + MLDSA_POLY),
            MLDSA_UPLOADED => Some(FULL_LEN),
            _ => None,
        }
    }
}
