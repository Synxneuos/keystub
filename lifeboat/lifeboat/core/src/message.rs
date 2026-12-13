//! The messages post-quantum keys sign.
//!
//! Every message is a SHA-256 digest over a domain tag and the fields it
//! commits to, so a signature for one purpose, program, vault or nonce can
//! never be replayed for another. The 32-byte digest is what the
//! Falcon-512 or ML-DSA-44 key signs (ML-DSA in FIPS 204 "pure" mode with
//! an empty context).

use crate::sha256;

pub const INIT_TAG: &[u8] = b"LIFEBOAT/v1/init";
pub const WITHDRAW_TAG: &[u8] = b"LIFEBOAT/v1/withdraw";

/// Signed by the Falcon-512 key when the vault is created: proves the
/// owner holds that key, and binds the ML-DSA-44 commitment and the
/// SLH-DSA-128s key and the chosen status authority to the vault, so nobody can register keys they do not
/// hold or swap the backups later.
pub fn init_message(
    program_id: &[u8; 32],
    vault: &[u8; 32],
    owner: &[u8; 32],
    falcon_pubkey: &[u8],
    mldsa_commitment: &[u8; 32],
    slh_pubkey: &[u8; 32],
    status_authority: &[u8; 32],
) -> [u8; 32] {
    sha256(&[
        INIT_TAG,
        program_id,
        vault,
        owner,
        falcon_pubkey,
        mldsa_commitment,
        slh_pubkey,
        status_authority,
    ])
}

/// Signed by the active post-quantum key to move lamports out of the vault.
/// `nonce` is the vault's current nonce, so each signature works once.
/// `valid_until_slot` bounds how long a signature that failed to land can
/// be replayed by someone who saw it.
pub fn withdraw_message(
    program_id: &[u8; 32],
    vault: &[u8; 32],
    nonce: u64,
    scheme: u8,
    recipient: &[u8; 32],
    lamports: u64,
    valid_until_slot: u64,
) -> [u8; 32] {
    sha256(&[
        WITHDRAW_TAG,
        program_id,
        vault,
        &nonce.to_le_bytes(),
        &[scheme],
        recipient,
        &lamports.to_le_bytes(),
        &valid_until_slot.to_le_bytes(),
    ])
}

/// The commitment to an ML-DSA-44 public key stored at creation.
pub fn mldsa_commitment(mldsa_pubkey: &[u8]) -> [u8; 32] {
    sha256(&[b"LIFEBOAT/v1/mldsa44-pk", mldsa_pubkey])
}
