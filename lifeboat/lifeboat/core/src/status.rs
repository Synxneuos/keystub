//! The scheme status account: which signature schemes count as broken.
//!
//! A program-owned PDA, seeds `["status", authority]`. Anyone can run a
//! status account for their own authority; each vault picks, at creation,
//! the authority it follows (a security council multisig, a wallet
//! provider, or the owner). There is no global admin.
//!
//! Choosing whom to follow cannot cost a vault its funds: marking a scheme
//! broken only ever demands *more* post-quantum proof. The worst a
//! malicious authority can do is mark every scheme broken, which freezes
//! spending (see `rules::active_scheme`), never moves funds.
//!
//! ```text
//! offset  size  field
//! 0       8     discriminator "LBSTATUS"
//! 8       32    authority allowed to mark schemes broken
//! 40      1     broken mask (see crate::broken)
//! 41      1     bump
//! ```
//!
//! Marking a scheme broken is one way: no instruction un-breaks a scheme,
//! so a compromised or careless authority can only push vaults towards
//! stronger keys, never back to a scheme that was declared unsafe.
//!
//! In this user-space version the chosen authority flips the bits. When the Solana Foundation's native
//! recovery-key program lands (targeted Q1 2027), the network itself makes
//! that call; the vault logic does not change.

use crate::{LifeboatError, Result};

pub const DISCRIMINATOR: [u8; 8] = *b"LBSTATUS";
pub const OFF_AUTHORITY: usize = 8;
pub const OFF_BROKEN: usize = 40;
pub const OFF_BUMP: usize = 41;
pub const LEN: usize = 42;
pub const SEED: &[u8] = b"status";

pub struct Status<'a>(&'a [u8]);

impl<'a> Status<'a> {
    pub fn load(data: &'a [u8]) -> Result<Self> {
        if data.len() != LEN || data[..8] != DISCRIMINATOR {
            return Err(LifeboatError::InvalidAccount);
        }
        if data[OFF_BROKEN] & !crate::broken::KNOWN != 0 {
            return Err(LifeboatError::InvalidAccount);
        }
        Ok(Self(data))
    }
    pub fn authority(&self) -> &'a [u8; 32] {
        self.0[OFF_AUTHORITY..OFF_AUTHORITY + 32].try_into().unwrap()
    }
    pub fn broken(&self) -> u8 {
        self.0[OFF_BROKEN]
    }
    pub fn bump(&self) -> u8 {
        self.0[OFF_BUMP]
    }
}

pub fn init(data: &mut [u8], authority: &[u8; 32], bump: u8) -> Result<()> {
    if data.len() != LEN {
        return Err(LifeboatError::InvalidAccount);
    }
    if data[..8] == DISCRIMINATOR {
        return Err(LifeboatError::AlreadyInitialized);
    }
    data[..8].copy_from_slice(&DISCRIMINATOR);
    data[OFF_AUTHORITY..OFF_AUTHORITY + 32].copy_from_slice(authority);
    data[OFF_BROKEN] = 0;
    data[OFF_BUMP] = bump;
    Ok(())
}

/// Add bits to the broken mask. `authority_signed` is whether the stored
/// authority signed the transaction.
pub fn mark_broken(data: &mut [u8], add: u8, authority_signed: bool) -> Result<u8> {
    Status::load(data)?;
    if !authority_signed {
        return Err(LifeboatError::NotStatusAuthority);
    }
    if add == 0 || add & !crate::broken::KNOWN != 0 {
        return Err(LifeboatError::InvalidStatus);
    }
    data[OFF_BROKEN] |= add;
    Ok(data[OFF_BROKEN])
}
