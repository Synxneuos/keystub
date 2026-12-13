//! # Lifeboat program
//!
//! Thin glue between Solana accounts and [`lifeboat_core`]: every decision
//! (who may spend, with which key, under which broken schemes) is made by
//! `lifeboat_core::rules`, the same code the clients and the Q-Day drill
//! test against. This file only checks addresses, signers and owners,
//! creates and grows accounts, and moves lamports.
//!
//! Instructions and accounts: see [`lifeboat_core::ix`].
//!
//! Compute: a Falcon-512 withdrawal verifies against the prepared key
//! stored in the vault (about 175K CU in Blueshift's measurements); an
//! ML-DSA-44 withdrawal verifies against the prepared key built during
//! activation (about 260K CU). Both fit in one transaction.
#![no_std]

use core::slice::from_ref;

use lifeboat_core::{LifeboatError, ix, rules, status, vault};
use pinocchio::{
    AccountView, Address, ProgramResult, Resize,
    account::MAX_PERMITTED_DATA_INCREASE,
    cpi::{Seed, Signer},
    error::ProgramError,
    sysvars::{Sysvar, clock::Clock, rent::Rent},
};
use pinocchio_system::{create_program_account_with_minimum_balance_signed, instructions::Transfer};

/// The program's address. Replace with the deployed program id before
/// building for a cluster.
pub const ID: Address = Address::new_from_array(*b"LIFEBOAT-PQ-VAULT-PROGRAM-ID-v01");

pinocchio::program_entrypoint!(process_instruction);
pinocchio::no_allocator!();
pinocchio::nostd_panic_handler!();

fn err(e: LifeboatError) -> ProgramError {
    ProgramError::Custom(e.code())
}

pub fn process_instruction(
    program_id: &Address,
    accounts: &mut [AccountView],
    data: &[u8],
) -> ProgramResult {
    if program_id != &ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    let Some((tag, rest)) = data.split_first() else {
        return Err(ProgramError::InvalidInstructionData);
    };
    match *tag {
        ix::INIT_STATUS => init_status(accounts),
        ix::MARK_BROKEN => mark_broken(accounts, rest),
        ix::INIT_VAULT => init_vault(accounts, rest),
        ix::WITHDRAW => withdraw(accounts, rest),
        ix::ACTIVATE_MLDSA => activate_mldsa(accounts, rest),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

/// InitStatus: create `["status", authority]` for the signing authority.
fn init_status(accounts: &mut [AccountView]) -> ProgramResult {
    let [authority, status_acc, _system] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !authority.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let auth = *authority.address().as_array();
    let (address, bump) = Address::find_program_address(&[status::SEED, &auth], &ID);
    if status_acc.address() != &address {
        return Err(ProgramError::InvalidSeeds);
    }
    let seeds = [Seed::from(status::SEED), Seed::from(&auth), Seed::from(from_ref(&bump))];
    create_program_account_with_minimum_balance_signed(
        status_acc,
        status::LEN,
        &ID,
        authority,
        None,
        &[Signer::from(&seeds)],
    )?;
    let mut d = status_acc.try_borrow_mut()?;
    status::init(&mut d, &auth, bump).map_err(err)
}

/// MarkBroken: the status authority adds bits to the broken mask. One way.
fn mark_broken(accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [authority, status_acc] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let [mask] = data else {
        return Err(ProgramError::InvalidInstructionData);
    };
    if !status_acc.owned_by(&ID) {
        return Err(ProgramError::InvalidAccountOwner);
    }
    let mut d = status_acc.try_borrow_mut()?;
    let stored = *status::Status::load(&d).map_err(err)?.authority();
    let signed = authority.is_signer() && authority.address().as_array() == &stored;
    status::mark_broken(&mut d, *mask, signed).map_err(err)?;
    Ok(())
}

/// InitVault: create `["vault", owner]` bound to the owner's keys.
fn init_vault(accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [payer, owner, vault_acc, _system] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !owner.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let p = ix::parse_init_vault(data).map_err(err)?;
    let owner_key = *owner.address().as_array();
    let (address, bump) = Address::find_program_address(&[vault::SEED, &owner_key], &ID);
    if vault_acc.address() != &address || p.bump != bump {
        return Err(ProgramError::InvalidSeeds);
    }
    let seeds = [Seed::from(vault::SEED), Seed::from(&owner_key), Seed::from(from_ref(&bump))];
    create_program_account_with_minimum_balance_signed(
        vault_acc,
        vault::BASE_LEN,
        &ID,
        payer,
        None,
        &[Signer::from(&seeds)],
    )?;
    let vault_key = *vault_acc.address().as_array();
    let mut d = vault_acc.try_borrow_mut()?;
    rules::init_vault(
        &mut d,
        bump,
        ID.as_array(),
        &vault_key,
        &owner_key,
        p.falcon_pubkey,
        p.mldsa_commitment,
        p.slh_pubkey,
        p.status_authority,
        p.pop_signature,
    )
    .map_err(err)
}

/// Withdraw: move lamports out with the active post-quantum scheme.
fn withdraw(accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault_acc, recipient, status_acc, owner] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let w = ix::parse_withdraw(data).map_err(err)?;
    if !vault_acc.owned_by(&ID) || !status_acc.owned_by(&ID) {
        return Err(ProgramError::InvalidAccountOwner);
    }
    let vault_key = *vault_acc.address().as_array();
    let recipient_key = *recipient.address().as_array();
    if recipient_key == vault_key {
        return Err(ProgramError::InvalidArgument);
    }

    // The status account must be the one this vault follows.
    let broken_mask = {
        let sd = status_acc.try_borrow()?;
        let s = status::Status::load(&sd).map_err(err)?;
        let vd = vault_acc.try_borrow()?;
        let v = vault::Vault::load(&vd).map_err(err)?;
        let expected = Address::create_program_address(
            &[status::SEED, v.status_authority(), &[s.bump()]],
            &ID,
        )?;
        if status_acc.address() != &expected {
            return Err(ProgramError::InvalidSeeds);
        }
        if owner.address().as_array() != v.owner() {
            return Err(ProgramError::InvalidArgument);
        }
        s.broken()
    };

    let rent = Rent::get()?.try_minimum_balance(vault_acc.data_len())?;
    rules::check_funds(vault_acc.lamports(), rent, w.lamports).map_err(err)?;

    {
        let mut vd = vault_acc.try_borrow_mut()?;
        rules::authorize_withdraw(
            &mut vd,
            broken_mask,
            owner.is_signer(),
            Clock::get()?.slot,
            &rules::Withdrawal {
                program_id: ID.as_array(),
                vault_address: &vault_key,
                recipient: &recipient_key,
                lamports: w.lamports,
                valid_until_slot: w.valid_until_slot,
                scheme: w.scheme,
                signature: w.signature,
            },
        )
        .map_err(err)?;
    }

    // Checked above: at most what the vault holds above its rent.
    vault_acc.set_lamports(vault_acc.lamports() - w.lamports);
    recipient.set_lamports(
        recipient
            .lamports()
            .checked_add(w.lamports)
            .ok_or(err(LifeboatError::Overflow))?,
    );
    Ok(())
}

/// ActivateMlDsa: upload and prepare the committed ML-DSA-44 key, as many
/// steps as fit in this instruction's 10 KiB of account growth.
fn activate_mldsa(accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [payer, vault_acc, _system] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !vault_acc.owned_by(&ID) {
        return Err(ProgramError::InvalidAccountOwner);
    }
    let a = ix::parse_activate(data).map_err(err)?;
    let len_before = vault_acc.data_len();
    let limit = len_before + MAX_PERMITTED_DATA_INCREASE;
    let mut pubkey = a.pubkey;
    let mut done = 0u8;
    while done < a.steps {
        let next = {
            let d = vault_acc.try_borrow()?;
            rules::next_activation_len(&d).map_err(err)?
        };
        let Some(next) = next else { break };
        if next > limit {
            break;
        }
        vault_acc.resize(next)?;
        let mut d = vault_acc.try_borrow_mut()?;
        rules::mldsa_activation_step(&mut d, pubkey.take()).map_err(err)?;
        done += 1;
    }
    if done == 0 {
        return Err(err(LifeboatError::ActivationOrder));
    }
    // The payer funds the rent for the bytes added, so activation never
    // eats into the owner's spendable balance.
    let rent = Rent::get()?;
    let added = rent
        .try_minimum_balance(vault_acc.data_len())?
        .saturating_sub(rent.try_minimum_balance(len_before)?);
    if added > 0 {
        Transfer {
            from: payer,
            to: vault_acc,
            lamports: added,
        }
        .invoke()?;
    }
    Ok(())
}
