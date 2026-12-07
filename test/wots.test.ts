import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  derivePrivkey,
  fromHex,
  masterFromMnemonic,
  mnemonicFromEntropy,
  recoverRoot,
  rootAt,
  signDigest,
  toHex,
  validateMnemonic,
  verifyDigest,
} from "../src/lib/wots";

const sessions: [string, string][] = [
  ["signing-session.json", "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"],
  ["signing-session-alt1.json", "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong"],
];

describe("Winternitz port matches Rust-generated fixtures", () => {
  for (const [file, mnemonic] of sessions) {
    const fx = JSON.parse(readFileSync(new URL(`./fixtures/${file}`, import.meta.url), "utf8"));
    const master = masterFromMnemonic(mnemonic);

    it(`${file}: wallet id = root at position 0`, () => {
      expect(toHex(rootAt(master, { wallet: 0, parent: 0, child: 0 }))).toBe(fx.wallet_id);
    });

    for (const s of fx.sessions) {
      const p = Number(s.position);
      it(`${file}: position ${p} root, signature, verify`, () => {
        const pos = { wallet: 0, parent: 0, child: p };
        expect(toHex(rootAt(master, pos))).toBe(s.current_root);
        const sig = signDigest(derivePrivkey(master, pos), fromHex(s.digest));
        expect(toHex(sig)).toBe(s.signature);
        expect(toHex(recoverRoot(sig, fromHex(s.digest)))).toBe(s.current_root);
        expect(verifyDigest(sig, fromHex(s.digest), fromHex(s.current_root))).toBe(true);
        const bad = fromHex(s.digest);
        bad[0] ^= 1;
        expect(verifyDigest(sig, bad, fromHex(s.current_root))).toBe(false);
      });
    }
  }

  it("mnemonic validation and generation", () => {
    expect(validateMnemonic("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about")).toBe(true);
    expect(validateMnemonic("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon")).toBe(false);
    // BIP-39 vector: all-zero 256-bit entropy
    expect(mnemonicFromEntropy(new Uint8Array(32))).toBe(
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art",
    );
  });
});
