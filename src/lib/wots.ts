// Winternitz one-time signatures — TypeScript port of Blueshift's
// winterwallet-core (MIT, https://github.com/blueshift-gg/winterwallet).
// Byte-for-byte compatible with the on-chain program
// winter5vMwvf51xrSVPTxbAAD6qiSTmPeRTSizMCQCa and with the Winterwallet CLI,
// so a vault made here can also be recovered with Blueshift's tools.
//
// Parameters fixed by the program: N = 22 message scalars + 2 checksum
// scalars = 24 scalars of 32 bytes (768-byte signatures), w = 256.

import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { hmac } from "@noble/hashes/hmac.js";
import { pbkdf2 } from "@noble/hashes/pbkdf2.js";
import { wordlist } from "@scure/bip39/wordlists/english.js";

export const N = 22;
export const TOTAL_SCALARS = N + 2;
export const SIGNATURE_LEN = TOTAL_SCALARS * 32;

const enc = new TextEncoder();
const MAGIC = enc.encode("Winternitz seed");

export type Bytes = Uint8Array;

function concat(parts: Bytes[]): Bytes {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function chain(seed: Bytes, iters: number): Bytes {
  let cur = seed;
  for (let i = 0; i < iters; i++) cur = sha256(cur);
  return cur;
}

/** SHA-256 over the concatenated parts, truncated to N bytes. */
export function messageHash(parts: Bytes[]): Bytes {
  return sha256(concat(parts)).slice(0, N);
}

// ── Mnemonic ─────────────────────────────────────────────────────────

export function normalizeMnemonic(m: string): string {
  return m.trim().toLowerCase().split(/\s+/).join(" ");
}

/** Validate a BIP-39 English mnemonic (words + checksum). */
export function validateMnemonic(mnemonic: string): boolean {
  const words = normalizeMnemonic(mnemonic).split(" ");
  const totalBits = { 12: 132, 15: 165, 18: 198, 21: 231, 24: 264 }[words.length];
  if (!totalBits) return false;
  const entropyBits = (totalBits * 32) / 33;
  const csBits = totalBits - entropyBits;
  const bits = new Uint8Array(33);
  let pos = 0;
  for (const w of words) {
    const idx = wordlist.indexOf(w);
    if (idx < 0) return false;
    for (let b = 10; b >= 0; b--) {
      if ((idx >> b) & 1) bits[pos >> 3] |= 1 << (7 - (pos & 7));
      pos++;
    }
  }
  const entropyBytes = entropyBits / 8;
  const h = sha256(bits.slice(0, entropyBytes));
  const mask = (0xff << (8 - csBits)) & 0xff;
  return (bits[entropyBytes] & mask) === (h[0] & mask);
}

/** 32 bytes of entropy → 24-word mnemonic (same algorithm as the Rust core). */
export function mnemonicFromEntropy(entropy: Bytes): string {
  if (entropy.length !== 32) throw new Error("entropy must be 32 bytes");
  const bits = new Uint8Array(33);
  bits.set(entropy);
  bits[32] = sha256(entropy)[0];
  const words: string[] = [];
  let pos = 0;
  for (let w = 0; w < 24; w++) {
    let idx = 0;
    for (let i = 0; i < 11; i++) {
      idx = (idx << 1) | ((bits[pos >> 3] >> (7 - (pos & 7))) & 1);
      pos++;
    }
    words.push(wordlist[idx]);
  }
  return words.join(" ");
}

export function generateMnemonic(): string {
  const e = new Uint8Array(32);
  crypto.getRandomValues(e);
  const m = mnemonicFromEntropy(e);
  e.fill(0);
  return m;
}

// ── Key derivation ───────────────────────────────────────────────────

export interface Master {
  key: Bytes;
  chainCode: Bytes;
}

/** BIP-39 seed (PBKDF2-HMAC-SHA512, 2048 rounds, no passphrase) → master. */
export function masterFromMnemonic(mnemonic: string): Master {
  const m = normalizeMnemonic(mnemonic);
  if (!validateMnemonic(m)) throw new Error("Invalid recovery words");
  const seed = pbkdf2(sha512, enc.encode(m), enc.encode("mnemonic"), { c: 2048, dkLen: 64 });
  const i = hmac(sha512, MAGIC, seed);
  return { key: i.slice(0, 32), chainCode: i.slice(32) };
}

function deriveChild(key: Bytes, chainCode: Bytes, index: number): [Bytes, Bytes] {
  const idx = new Uint8Array(4);
  new DataView(idx.buffer).setUint32(0, (index | 0x80000000) >>> 0, false);
  const i = hmac(sha512, chainCode, concat([new Uint8Array([0]), key, idx]));
  return [i.slice(0, 32), i.slice(32)];
}

export interface Position {
  wallet: number;
  parent: number;
  child: number;
}

/** Private scalars (24 × 32 bytes) at a position. Keep in memory briefly only. */
export function derivePrivkey(master: Master, pos: Position): Bytes[] {
  let k = master.key;
  let c = master.chainCode;
  for (const idx of [pos.wallet, pos.parent, pos.child]) [k, c] = deriveChild(k, c, idx);
  const out: Bytes[] = [];
  for (let i = 0; i < TOTAL_SCALARS; i++) out.push(deriveChild(k, c, i)[0]);
  return out;
}

export function pubkeyFromPrivkey(sk: Bytes[]): Bytes[] {
  return sk.map((s) => chain(s, 255));
}

const LEAF = new Uint8Array([0]);
const NODE = new Uint8Array([1]);

/** Domain-separated Merkle root with right-edge self-duplication (matches Rust). */
export function merklize(pk: Bytes[]): Bytes {
  const stack: Bytes[] = [];
  const levels: number[] = [];
  for (const leaf of pk) {
    let h = sha256(concat([LEAF, leaf]));
    let level = 0;
    while (stack.length && levels[levels.length - 1] === level) {
      const top = stack.pop()!;
      levels.pop();
      h = sha256(concat([NODE, top, h]));
      level++;
    }
    stack.push(h);
    levels.push(level);
  }
  while (stack.length > 1) {
    let top = stack.pop()!;
    let topLevel = levels.pop()!;
    const nextLevel = levels[levels.length - 1];
    while (topLevel < nextLevel) {
      top = sha256(concat([NODE, top, top]));
      topLevel++;
    }
    const next = stack.pop()!;
    levels.pop();
    stack.push(sha256(concat([NODE, next, top])));
    levels.push(topLevel + 1);
  }
  return stack[0];
}

/** The 32-byte root (commitment) of the key at a position. */
export function rootAt(master: Master, pos: Position): Bytes {
  return merklize(pubkeyFromPrivkey(derivePrivkey(master, pos)));
}

/** Sign an N-byte digest with the private scalars at one position. */
export function signDigest(sk: Bytes[], digest: Bytes): Bytes {
  if (digest.length < N) throw new Error("digest too short");
  const sig: Bytes[] = [];
  let checksum = 0;
  for (let i = 0; i < N; i++) {
    const b = digest[i];
    sig.push(chain(sk[i], b));
    checksum += 255 - b;
  }
  sig.push(chain(sk[N], (checksum >> 8) & 0xff));
  sig.push(chain(sk[N + 1], checksum & 0xff));
  return concat(sig);
}

/** Recover the pubkey a signature implies for a digest, then merklize. */
export function recoverRoot(signature: Bytes, digest: Bytes): Bytes {
  if (signature.length !== SIGNATURE_LEN) throw new Error("bad signature length");
  const pk: Bytes[] = [];
  let checksum = 0;
  for (let i = 0; i < N; i++) {
    const b = digest[i];
    pk.push(chain(signature.slice(i * 32, i * 32 + 32), 255 - b));
    checksum += 255 - b;
  }
  pk.push(chain(signature.slice(N * 32, N * 32 + 32), 255 - ((checksum >> 8) & 0xff)));
  pk.push(chain(signature.slice((N + 1) * 32), 255 - (checksum & 0xff)));
  return merklize(pk);
}

export function verifyDigest(signature: Bytes, digest: Bytes, root: Bytes): boolean {
  return equalBytes(recoverRoot(signature, digest), root);
}

export function equalBytes(a: Bytes, b: Bytes): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

export const toHex = (b: Bytes) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export const fromHex = (h: string) =>
  new Uint8Array((h.match(/../g) ?? []).map((x) => parseInt(x, 16)));
