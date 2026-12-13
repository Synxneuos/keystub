//! The authorization rules. Pure functions over account bytes: the program
//! calls them with live account data, the tests and the Q-Day drill call
//! them with the same bytes off chain.

use crate::message::{init_message, mldsa_commitment, withdraw_message};
use crate::sizes::*;
use crate::vault::{self, Vault};
use crate::{LifeboatError, Result, broken, scheme};
use solana_falcon512::{Falcon512PreparedPubkey, Falcon512Pubkey, Falcon512Signature};
use solana_ml_dsa::ml_dsa_44::{PreparedPoly, PreparedVerifyingKey, Signature, VerifyingKey};

/// The scheme a vault must be spent with under the given broken mask.
///
/// Falcon-512 first (smallest signature, cheapest to verify), then
/// ML-DSA-44. SLH-DSA-128s is registered at creation as a hash-based last
/// resort, but this version cannot verify it onchain (its 7,856-byte
/// signature is larger than a 4,096-byte transaction), so if both lattice
/// schemes are broken, spending stops until a recovery path for it ships.
pub fn active_scheme(broken_mask: u8, mldsa_ready: bool) -> Result<u8> {
    if broken_mask & broken::FALCON_512 == 0 {
        Ok(scheme::FALCON_512)
    } else if broken_mask & broken::ML_DSA_44 == 0 {
        if mldsa_ready {
            Ok(scheme::ML_DSA_44)
        } else {
            Err(LifeboatError::MlDsaNotActivated)
        }
    } else {
        Err(LifeboatError::NoSafeScheme)
    }
}

/// Create a vault in `data` (zeroed, [`vault::BASE_LEN`] bytes).
///
/// `pop_signature` is a Falcon-512 signature over [`init_message`]: it
/// proves the owner holds the Falcon key, and binds the ML-DSA-44
/// commitment, the SLH-DSA-128s key and the status authority, none of
/// which can change afterwards.
#[allow(clippy::too_many_arguments)]
pub fn init_vault(
    data: &mut [u8],
    bump: u8,
    program_id: &[u8; 32],
    vault_address: &[u8; 32],
    owner: &[u8; 32],
    falcon_pubkey: &[u8],
    mldsa_commit: &[u8; 32],
    slh_pubkey: &[u8; 32],
    status_authority: &[u8; 32],
    pop_signature: &[u8],
) -> Result<()> {
    if data.len() != vault::BASE_LEN {
        return Err(LifeboatError::InvalidAccount);
    }
    if data[..8] == vault::DISCRIMINATOR {
        return Err(LifeboatError::AlreadyInitialized);
    }
    let pubkey = Falcon512Pubkey::<false>::try_from(falcon_pubkey)
        .map_err(|_| LifeboatError::InvalidEncoding)?;
    let prepared = pubkey
        .try_prepare_pubkey()
        .map_err(|_| LifeboatError::InvalidEncoding)?;
    let signature =
        Falcon512Signature::try_from(pop_signature).map_err(|_| LifeboatError::InvalidEncoding)?;
    let message = init_message(
        program_id,
        vault_address,
        owner,
        falcon_pubkey,
        mldsa_commit,
        slh_pubkey,
        status_authority,
    );
    if !signature.verify_with_prepared(&message, &prepared) {
        return Err(LifeboatError::BadProofOfPossession);
    }

    data.fill(0);
    data[..8].copy_from_slice(&vault::DISCRIMINATOR);
    data[vault::OFF_VERSION] = vault::VERSION;
    data[vault::OFF_BUMP] = bump;
    data[vault::OFF_MLDSA_STATE] = vault::MLDSA_COMMITTED;
    data[vault::OFF_OWNER..vault::OFF_OWNER + 32].copy_from_slice(owner);
    data[vault::OFF_MLDSA_COMMIT..vault::OFF_MLDSA_COMMIT + 32].copy_from_slice(mldsa_commit);
    data[vault::OFF_SLH_PUBKEY..vault::OFF_SLH_PUBKEY + 32].copy_from_slice(slh_pubkey);
    data[vault::OFF_STATUS_AUTHORITY..vault::OFF_STATUS_AUTHORITY + 32]
        .copy_from_slice(status_authority);
    let prepared_bytes = prepared.as_bytes();
    let prepared_bytes: &[u8] = prepared_bytes.as_ref();
    data[vault::OFF_FALCON..vault::OFF_FALCON + FALCON_PREPARED].copy_from_slice(prepared_bytes);
    Ok(())
}

/// What a withdrawal asks for.
pub struct Withdrawal<'a> {
    pub program_id: &'a [u8; 32],
    pub vault_address: &'a [u8; 32],
    pub recipient: &'a [u8; 32],
    pub lamports: u64,
    pub valid_until_slot: u64,
    pub scheme: u8,
    pub signature: &'a [u8],
}

/// Authorize a withdrawal and advance the vault's nonce.
///
/// - `broken_mask` comes from the status account.
/// - `owner_signed` is whether the vault owner's Ed25519 key signed the
///   transaction. It is required unless Ed25519 is marked broken, and never
///   enough on its own.
/// - `current_slot` is the cluster's slot.
pub fn authorize_withdraw(
    data: &mut [u8],
    broken_mask: u8,
    owner_signed: bool,
    current_slot: u64,
    w: &Withdrawal,
) -> Result<()> {
    let v = Vault::load(data)?;
    if broken_mask & broken::ED25519 == 0 && !owner_signed {
        return Err(LifeboatError::MissingOwnerSignature);
    }
    if current_slot > w.valid_until_slot {
        return Err(LifeboatError::Expired);
    }
    let active = active_scheme(broken_mask, v.mldsa_ready())?;
    if w.scheme != active {
        return Err(LifeboatError::WrongScheme);
    }
    let nonce = v.nonce();
    let message = withdraw_message(
        w.program_id,
        w.vault_address,
        nonce,
        w.scheme,
        w.recipient,
        w.lamports,
        w.valid_until_slot,
    );

    let ok = match w.scheme {
        scheme::FALCON_512 => {
            let prepared = Falcon512PreparedPubkey::<false>::try_from_slice(v.falcon_prepared())
                .map_err(|_| LifeboatError::InvalidAccount)?;
            let signature = Falcon512Signature::try_from_slice(w.signature)
                .map_err(|_| LifeboatError::InvalidEncoding)?;
            signature.verify_with_prepared(&message, prepared)
        }
        scheme::ML_DSA_44 => {
            let prepared = PreparedVerifyingKey::<false>::ref_from_bytes(
                v.mldsa_prepared().ok_or(LifeboatError::MlDsaNotActivated)?,
            )
            .map_err(|_| LifeboatError::InvalidAccount)?;
            let signature =
                Signature::ref_from_bytes(w.signature).map_err(|_| LifeboatError::InvalidEncoding)?;
            prepared.verify(&message, signature).is_ok()
        }
        _ => false,
    };
    if !ok {
        return Err(LifeboatError::BadSignature);
    }

    let next = nonce.checked_add(1).ok_or(LifeboatError::Overflow)?;
    data[vault::OFF_NONCE..vault::OFF_NONCE + 8].copy_from_slice(&next.to_le_bytes());
    Ok(())
}

/// Lamports a withdrawal may take: the vault keeps its rent-exempt minimum.
pub fn check_funds(balance: u64, rent_exempt_minimum: u64, lamports: u64) -> Result<()> {
    let available = balance.saturating_sub(rent_exempt_minimum);
    if lamports == 0 || lamports > available {
        return Err(LifeboatError::InsufficientFunds);
    }
    Ok(())
}

/// The account length after the next activation step, from the vault's
/// header alone, or `None` when activation is complete.
pub fn next_activation_len(data: &[u8]) -> Result<Option<usize>> {
    Ok(Vault::load(data)?.next_activation_len())
}

/// One ML-DSA-44 activation step. Anyone may send it: the commitment made
/// at creation decides which key is accepted.
///
/// The program first grows the account to [`next_activation_len`], then
/// calls this with the grown data. Steps:
///
/// 1. upload the 1,312-byte public key (checked against the commitment),
/// 2. twenty steps, each preparing one 1,024-byte polynomial of the key,
/// 3. append the 64-byte public key hash; the key is then ready.
///
/// Returns the vault's ML-DSA state after the step.
pub fn mldsa_activation_step(data: &mut [u8], pubkey: Option<&[u8]>) -> Result<u8> {
    // Validate against the length before growth.
    let (state, polys, after) = {
        if data.len() < vault::BASE_LEN || data[..8] != vault::DISCRIMINATOR {
            return Err(LifeboatError::InvalidAccount);
        }
        let state = data[vault::OFF_MLDSA_STATE];
        let polys = data[vault::OFF_MLDSA_POLYS] as usize;
        let after = match state {
            vault::MLDSA_COMMITTED => vault::OFF_MLDSA_PREPARED,
            vault::MLDSA_UPLOADED if polys < MLDSA_POLYS => {
                vault::OFF_MLDSA_PREPARED + (polys + 1) * MLDSA_POLY
            }
            vault::MLDSA_UPLOADED if polys == MLDSA_POLYS => vault::FULL_LEN,
            _ => return Err(LifeboatError::ActivationOrder),
        };
        (state, polys, after)
    };
    if data.len() != after {
        return Err(LifeboatError::InvalidAccount);
    }

    match state {
        vault::MLDSA_COMMITTED => {
            let pk = pubkey.ok_or(LifeboatError::InvalidEncoding)?;
            if pk.len() != MLDSA_PUBKEY {
                return Err(LifeboatError::InvalidEncoding);
            }
            let commit: [u8; 32] = data[vault::OFF_MLDSA_COMMIT..vault::OFF_MLDSA_COMMIT + 32]
                .try_into()
                .unwrap();
            if mldsa_commitment(pk) != commit {
                return Err(LifeboatError::CommitmentMismatch);
            }
            data[vault::OFF_MLDSA_PUBKEY..vault::OFF_MLDSA_PUBKEY + MLDSA_PUBKEY]
                .copy_from_slice(pk);
            data[vault::OFF_MLDSA_STATE] = vault::MLDSA_UPLOADED;
            data[vault::OFF_MLDSA_POLYS] = 0;
            Ok(vault::MLDSA_UPLOADED)
        }
        _ => {
            if pubkey.is_some() {
                return Err(LifeboatError::ActivationOrder);
            }
            let (head, prepared) = data.split_at_mut(vault::OFF_MLDSA_PREPARED);
            let pk = VerifyingKey::<false>::ref_from_bytes(
                &head[vault::OFF_MLDSA_PUBKEY..vault::OFF_MLDSA_PUBKEY + MLDSA_PUBKEY],
            )
            .map_err(|_| LifeboatError::InvalidAccount)?;
            if polys < MLDSA_POLYS {
                let mut poly = PreparedPoly::ZERO;
                pk.prepare_poly_into(polys, &mut poly)
                    .map_err(|_| LifeboatError::InvalidAccount)?;
                prepared[polys * MLDSA_POLY..(polys + 1) * MLDSA_POLY]
                    .copy_from_slice(poly.as_bytes());
                head[vault::OFF_MLDSA_POLYS] = (polys + 1) as u8;
                Ok(vault::MLDSA_UPLOADED)
            } else {
                let off = PreparedVerifyingKey::<false>::PUBLIC_KEY_HASH_OFFSET;
                prepared[off..off + MLDSA_KEY_HASH].copy_from_slice(&pk.public_key_hash());
                head[vault::OFF_MLDSA_STATE] = vault::MLDSA_READY;
                Ok(vault::MLDSA_READY)
            }
        }
    }
}
