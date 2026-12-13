//! A small in-memory model of the accounts the Lifeboat program touches,
//! driven by exactly the `lifeboat_core::rules` functions the program calls.
//! It mirrors the program's checks (owners, signers, rent, lamport moves)
//! so the Q-Day drill exercises the real authorization code with real
//! Falcon-512 and ML-DSA-44 signatures.

use lifeboat_core::{LifeboatError, Result, rules, status, vault};

/// Rent-exempt minimum as the runtime computes it today:
/// (128 + data length) bytes x 3,480 lamports per byte-year x 2 years.
pub fn rent_exempt(len: usize) -> u64 {
    (128 + len as u64) * 3_480 * 2
}

/// Account data with 8-byte alignment, as the runtime provides it.
#[derive(Clone)]
pub struct Data(Vec<u64>, usize);

impl Data {
    pub fn zeroed(len: usize) -> Self {
        Self(vec![0u64; len.div_ceil(8)], len)
    }
    pub fn bytes(&self) -> &[u8] {
        // SAFETY: u64 storage reinterpreted as bytes, within its length.
        unsafe { core::slice::from_raw_parts(self.0.as_ptr() as *const u8, self.1) }
    }
    pub fn bytes_mut(&mut self) -> &mut [u8] {
        // SAFETY: as above, uniquely borrowed.
        unsafe { core::slice::from_raw_parts_mut(self.0.as_mut_ptr() as *mut u8, self.1) }
    }
    pub fn resize(&mut self, len: usize) {
        self.0.resize(len.div_ceil(8), 0);
        if len > self.1 {
            let old = self.1;
            self.1 = len;
            self.bytes_mut()[old..].fill(0);
        } else {
            self.1 = len;
        }
    }
}

pub struct Account {
    pub lamports: u64,
    pub data: Data,
}

/// The world: one status account, one vault, and wallets.
pub struct World {
    pub program_id: [u8; 32],
    pub slot: u64,
    pub status_authority: [u8; 32],
    pub status: Account,
    pub vault_address: [u8; 32],
    pub vault: Option<Account>,
    pub owner: [u8; 32],
}

impl World {
    pub fn new(owner: [u8; 32], status_authority: [u8; 32]) -> Self {
        let mut s = Data::zeroed(status::LEN);
        status::init(s.bytes_mut(), &status_authority, 255).unwrap();
        Self {
            program_id: *b"LIFEBOAT-PQ-VAULT-PROGRAM-ID-v01",
            slot: 1_000,
            status_authority,
            status: Account {
                lamports: rent_exempt(status::LEN),
                data: s,
            },
            vault_address: lifeboat_core::sha256(&[b"vault-pda", &owner]),
            vault: None,
            owner,
        }
    }

    pub fn broken(&self) -> u8 {
        status::Status::load(self.status.data.bytes()).unwrap().broken()
    }

    /// InitVault, as the program runs it.
    pub fn init_vault(&mut self, owner_signed: bool, data: &[u8]) -> Result<()> {
        if !owner_signed {
            return Err(LifeboatError::MissingOwnerSignature);
        }
        if self.vault.is_some() {
            return Err(LifeboatError::AlreadyInitialized);
        }
        let p = lifeboat_core::ix::parse_init_vault(&data[1..])?;
        let mut d = Data::zeroed(vault::BASE_LEN);
        rules::init_vault(
            d.bytes_mut(),
            p.bump,
            &self.program_id,
            &self.vault_address,
            &self.owner,
            p.falcon_pubkey,
            p.mldsa_commitment,
            p.slh_pubkey,
            p.status_authority,
            p.pop_signature,
        )?;
        self.vault = Some(Account {
            lamports: rent_exempt(vault::BASE_LEN),
            data: d,
        });
        Ok(())
    }

    pub fn deposit(&mut self, lamports: u64) {
        self.vault.as_mut().unwrap().lamports += lamports;
    }

    pub fn vault_view(&self) -> vault::Vault<'_> {
        vault::Vault::load(self.vault.as_ref().unwrap().data.bytes()).unwrap()
    }

    pub fn balance(&self) -> u64 {
        let v = self.vault.as_ref().unwrap();
        v.lamports - rent_exempt(v.data.bytes().len())
    }

    /// Withdraw, as the program runs it. Returns the lamports moved.
    pub fn withdraw(
        &mut self,
        owner_signed: bool,
        recipient: &[u8; 32],
        data: &[u8],
    ) -> Result<u64> {
        let w = lifeboat_core::ix::parse_withdraw(&data[1..])?;
        let broken = self.broken();
        let slot = self.slot;
        let v = self.vault.as_mut().ok_or(LifeboatError::InvalidAccount)?;
        let rent = rent_exempt(v.data.bytes().len());
        rules::check_funds(v.lamports, rent, w.lamports)?;
        rules::authorize_withdraw(
            v.data.bytes_mut(),
            broken,
            owner_signed,
            slot,
            &rules::Withdrawal {
                program_id: &self.program_id,
                vault_address: &self.vault_address,
                recipient,
                lamports: w.lamports,
                valid_until_slot: w.valid_until_slot,
                scheme: w.scheme,
                signature: w.signature,
            },
        )?;
        v.lamports -= w.lamports;
        Ok(w.lamports)
    }

    /// MarkBroken, as the program runs it.
    pub fn mark_broken(&mut self, signer: &[u8; 32], mask: u8) -> Result<u8> {
        let signed = signer == &self.status_authority;
        status::mark_broken(self.status.data.bytes_mut(), mask, signed)
    }

    /// ActivateMlDsa, as the program runs it (growth capped at 10 KiB per
    /// instruction). Returns the steps taken.
    pub fn activate(&mut self, steps: u8, pubkey: Option<&[u8]>) -> Result<u8> {
        let v = self.vault.as_mut().ok_or(LifeboatError::InvalidAccount)?;
        let len_before = v.data.bytes().len();
        let limit = len_before + 10_240;
        let mut pk = pubkey;
        let mut done = 0;
        while done < steps {
            let Some(next) = rules::next_activation_len(v.data.bytes())? else {
                break;
            };
            if next > limit {
                break;
            }
            let backup = v.data.clone();
            v.data.resize(next);
            if let Err(e) = rules::mldsa_activation_step(v.data.bytes_mut(), pk.take()) {
                v.data = backup; // a failed instruction changes nothing
                return Err(e);
            }
            done += 1;
        }
        if done == 0 {
            return Err(LifeboatError::ActivationOrder);
        }
        // The payer funds the rent for the bytes this instruction added, so
        // activation never eats into the owner's spendable balance.
        v.lamports += rent_exempt(v.data.bytes().len()) - rent_exempt(len_before);
        Ok(done)
    }

    /// Run activation to completion. Returns the instructions it took.
    pub fn activate_all(&mut self, pubkey: &[u8]) -> Result<usize> {
        let mut first = Some(pubkey);
        let mut txs = 0;
        while !self.vault_view().mldsa_ready() {
            self.activate(255, first.take())?;
            txs += 1;
        }
        Ok(txs)
    }
}
