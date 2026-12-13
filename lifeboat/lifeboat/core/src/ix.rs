//! Instruction data. The first byte is the instruction.
//!
//! | # | Instruction    | Accounts                                                      | Data after the tag |
//! |---|----------------|---------------------------------------------------------------|--------------------|
//! | 0 | InitStatus     | authority (signer, writable), status (writable), system       | bump |
//! | 1 | MarkBroken     | authority (signer), status (writable)                         | mask to add |
//! | 2 | InitVault      | payer (signer, writable), owner (signer), vault (writable), system | bump, Falcon pk (897), ML-DSA commitment (32), SLH-DSA pk (32), status authority (32), Falcon proof of possession (666) |
//! | 3 | Withdraw       | vault (writable), recipient (writable), status, owner         | scheme, lamports (u64), valid until slot (u64), signature |
//! | 4 | ActivateMlDsa  | payer (signer, writable), vault (writable), system            | steps (u8), then the ML-DSA pk (1312) on the first step only |
//!
//! Deposits need no instruction: send SOL to the vault address with a
//! System transfer.
//!
//! `InitVault` needs the owner's signature, so nobody can open a vault for
//! someone else's wallet with keys they control. In `Withdraw`, the owner
//! account must be a signer unless Ed25519 is marked broken in the status
//! account the vault follows; a post-quantum signature is always required.
//! InitVault (1,661 bytes of data) and an ML-DSA Withdraw (2,439 bytes)
//! need the 4,096-byte transaction v1 format, live on mainnet since
//! 15 September 2026.

use crate::sizes::*;
use crate::{LifeboatError, Result};

pub const INIT_STATUS: u8 = 0;
pub const MARK_BROKEN: u8 = 1;
pub const INIT_VAULT: u8 = 2;
pub const WITHDRAW: u8 = 3;
pub const ACTIVATE_MLDSA: u8 = 4;

pub const INIT_VAULT_LEN: usize = 1 + 1 + FALCON_PUBKEY + 32 + SLH_PUBKEY + 32 + FALCON_SIGNATURE;

pub struct InitVault<'a> {
    pub bump: u8,
    pub falcon_pubkey: &'a [u8],
    pub mldsa_commitment: &'a [u8; 32],
    pub slh_pubkey: &'a [u8; 32],
    pub status_authority: &'a [u8; 32],
    pub pop_signature: &'a [u8],
}

pub struct Withdraw<'a> {
    pub scheme: u8,
    pub lamports: u64,
    pub valid_until_slot: u64,
    pub signature: &'a [u8],
}

pub struct ActivateMlDsa<'a> {
    pub steps: u8,
    pub pubkey: Option<&'a [u8]>,
}

fn take<'a>(data: &mut &'a [u8], n: usize) -> Result<&'a [u8]> {
    if data.len() < n {
        return Err(LifeboatError::InvalidEncoding);
    }
    let (head, tail) = data.split_at(n);
    *data = tail;
    Ok(head)
}

fn arr32<'a>(data: &mut &'a [u8]) -> Result<&'a [u8; 32]> {
    Ok(take(data, 32)?.try_into().unwrap())
}

fn u64le(data: &mut &[u8]) -> Result<u64> {
    Ok(u64::from_le_bytes(take(data, 8)?.try_into().unwrap()))
}

pub fn parse_init_vault(mut d: &[u8]) -> Result<InitVault<'_>> {
    if d.len() != INIT_VAULT_LEN - 1 {
        return Err(LifeboatError::InvalidEncoding);
    }
    Ok(InitVault {
        bump: take(&mut d, 1)?[0],
        falcon_pubkey: take(&mut d, FALCON_PUBKEY)?,
        mldsa_commitment: arr32(&mut d)?,
        slh_pubkey: arr32(&mut d)?,
        status_authority: arr32(&mut d)?,
        pop_signature: take(&mut d, FALCON_SIGNATURE)?,
    })
}

pub fn parse_withdraw(mut d: &[u8]) -> Result<Withdraw<'_>> {
    let scheme = take(&mut d, 1)?[0];
    let lamports = u64le(&mut d)?;
    let valid_until_slot = u64le(&mut d)?;
    Ok(Withdraw {
        scheme,
        lamports,
        valid_until_slot,
        signature: d,
    })
}

pub fn parse_activate(mut d: &[u8]) -> Result<ActivateMlDsa<'_>> {
    let steps = take(&mut d, 1)?[0];
    if steps == 0 {
        return Err(LifeboatError::InvalidEncoding);
    }
    let pubkey = match d.len() {
        0 => None,
        MLDSA_PUBKEY => Some(d),
        _ => return Err(LifeboatError::InvalidEncoding),
    };
    Ok(ActivateMlDsa { steps, pubkey })
}

/// Builders, for clients.
pub fn encode_init_vault(v: &InitVault) -> [u8; INIT_VAULT_LEN] {
    let mut out = [0u8; INIT_VAULT_LEN];
    let mut i = 0;
    for part in [
        &[INIT_VAULT][..],
        &[v.bump],
        v.falcon_pubkey,
        v.mldsa_commitment,
        v.slh_pubkey,
        v.status_authority,
        v.pop_signature,
    ] {
        out[i..i + part.len()].copy_from_slice(part);
        i += part.len();
    }
    out
}

/// Withdraw data header (18 bytes); the signature follows it.
pub fn encode_withdraw_header(scheme: u8, lamports: u64, valid_until_slot: u64) -> [u8; 18] {
    let mut out = [0u8; 18];
    out[0] = WITHDRAW;
    out[1] = scheme;
    out[2..10].copy_from_slice(&lamports.to_le_bytes());
    out[10..18].copy_from_slice(&valid_until_slot.to_le_bytes());
    out
}
