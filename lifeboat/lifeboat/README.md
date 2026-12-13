# Lifeboat

**Post-quantum recovery keys for Solana vaults, usable today.**

Solana's plan for quantum safety (Solana Foundation, 3 Dec 2026) is a native program where users pre-register recovery keys under several post-quantum schemes, so that if one scheme breaks the network moves to a key the user still holds. That program is targeted for Q1 2027. Lifeboat implements the same model as an ordinary Solana program, with a working end-to-end drill, so wallets and users can protect funds now and the transition later is a drop-in.

Lifeboat is the new recovery layer of [Keystub](https://github.com/Synxneuos/keystub), our post-quantum vault.

## What it does

- **One seed phrase, three post-quantum keys.** Falcon-512, ML-DSA-44 and SLH-DSA-128s keys are derived from the wallet's existing BIP-39 seed. Nothing new to back up.
- **Every backup registered at creation.** The vault stores the Falcon key, a hash commitment to the ML-DSA key and the SLH-DSA key. A Falcon proof of possession, checked onchain, binds them. None can change afterwards.
- **Hybrid spending.** Moving funds needs a signature from the active post-quantum scheme, plus the owner's Ed25519 signature while Ed25519 is still trusted. An Ed25519 signature alone can never move funds, change keys or change the active scheme.
- **Scheme kill-switch.** A status account marks schemes broken (one way, never undone). Ed25519 broken: the vault becomes post-quantum only. Falcon broken: even valid Falcon signatures stop counting and the pre-committed ML-DSA key takes over, with the same address and no fund migration. Every lattice scheme broken: spending freezes, never leaks.
- **No global admin.** Each vault picks, at creation, which authority's status account it follows (a security council multisig, a wallet provider, or the owner). A malicious authority can at worst freeze a vault, never take funds.
- **Cheap until needed.** The base vault is 1,176 bytes. The 21,856 bytes of ML-DSA material are uploaded only if Falcon is ever marked broken, by anyone, in 3 transactions, with the payer covering the extra rent.

## Q-Day Drill

```
cargo run --release -p lifeboat-drill --bin qday-drill
```

Walks one vault through three breaks with real keys and Lifeboat's onchain rules deciding every step: an attacker holding the owner's Ed25519 private key tries to drain it, re-register it and swap in their own backup key (all blocked); Falcon is marked broken and a valid Falcon signature is rejected; the owner recovers with ML-DSA at the same address; with every lattice scheme broken the vault freezes and the owner proves ownership with the hash-based SLH-DSA key. The attacker ends with 0 SOL.

## Layout

| Folder | What |
|---|---|
| `core/` | `no_std`. Account layouts, signed messages, and every authorization rule. Shared by the program and all clients, so the bytes a wallet signs are the bytes the program checks. |
| `program/` | The onchain program (Pinocchio). Thin glue: addresses, signers, owners, account growth, lamport moves. All decisions come from `core`. |
| `sdk/` | Seed-to-key derivation, signing, instruction data. |
| `drill/` | The Q-Day drill and its tests, running `core`'s rules against real signatures. |

## Cryptography

| Scheme | Role | Keygen from seed | Onchain verify |
|---|---|---|---|
| Falcon-512 | Active key | PQClean reference keygen fed the HKDF seed (vendored, MIT) | Blueshift `solana-falcon512`, ~175K CU |
| ML-DSA-44 (FIPS 204) | Backup, pre-committed | FIPS 204 `KeyGen_internal`, cross-checked against an independent implementation | Blueshift `solana-ml-dsa`, ~260K CU, prepared key |
| SLH-DSA-SHAKE-128s (FIPS 205) | Hash-based last resort | FIPS 205 `slh_keygen_internal` | Not onchain in this version (7,856 B signature exceeds a 4,096 B transaction); offchain proof |

All messages are SHA-256 digests with a domain tag over program id, vault, nonce, scheme, recipient, amount and expiry slot: no replay across vaults, programs, schemes or nonces.

Tests check that SDK signatures verify with the exact onchain verifier crates, that keys re-derive identically (pinned fingerprints), and that ML-DSA keygen matches an independent FIPS 204 implementation.

```
cargo test --release --workspace     # 19 tests
```

## Status and limits

- Program logic is tested natively through `core`; the SBF build and validator tests are the next step (`cargo build-sbf --manifest-path program/Cargo.toml`). The program id is a placeholder until deploy.
- InitVault and ML-DSA withdrawals need the 4,096-byte transaction v1 format (live on mainnet since 15 Sep 2026).
- Falcon's seed-to-key mapping depends on PQClean's keygen (FIPS 206 is not yet published); it is pinned by test vectors.
- Not audited.

## Built during Quantum Solana (13-16 Dec 2026)

Everything in this folder (`core`, `program`, `sdk`, `drill`) was built during the hackathon, on top of Keystub. It uses Blueshift's open-source Falcon-512 and ML-DSA-44 verifiers, PQClean's Falcon-512 reference code, and RustCrypto's ML-DSA and SLH-DSA crates.

License: MIT.
