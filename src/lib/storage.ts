// Local storage for this browser only. The recovery words are stored only
// encrypted (PBKDF2-SHA256 600k → AES-GCM-256) and never leave the device.

import type { PendingAdvance } from "./vault";

export type Network = "mainnet" | "devnet";

export interface SavedVault {
  id: string; // wallet id hex
  pda: string;
  name: string;
  createdAt: number;
  enc: { salt: string; iv: string; ct: string };
}

const VAULTS = "keystub.vaults.v1";
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function keyFrom(password: string, salt: Uint8Array) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations: 600_000 },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function encryptWords(words: string, password: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await keyFrom(password, salt);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(words)));
  return { salt: b64(salt), iv: b64(iv), ct: b64(ct) };
}

export async function decryptWords(enc: SavedVault["enc"], password: string) {
  try {
    const key = await keyFrom(password, unb64(enc.salt));
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(enc.iv) as BufferSource }, key, unb64(enc.ct) as BufferSource);
    return new TextDecoder().decode(pt);
  } catch {
    throw new Error("Wrong password.");
  }
}

function read<T>(k: string, fallback: T): T {
  try {
    const v = localStorage.getItem(k);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}
function write(k: string, v: unknown) {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch {
    /* storage unavailable */
  }
}

export const listVaults = () => read<SavedVault[]>(VAULTS, []);
export function saveVault(v: SavedVault) {
  write(VAULTS, [...listVaults().filter((x) => x.id !== v.id), v]);
}
export function removeVault(id: string) {
  write(VAULTS, listVaults().filter((x) => x.id !== id));
}

const hintKey = (net: Network, id: string) => `keystub.pos.${net}.${id}`;
export const getHint = (net: Network, id: string) => read<number>(hintKey(net, id), 1);
export const setHint = (net: Network, id: string, p: number) => write(hintKey(net, id), p);

const pendKey = (net: Network, id: string) => `keystub.pending.${net}.${id}`;
export const getPending = (net: Network, id: string) => read<PendingAdvance | null>(pendKey(net, id), null);
export const setPending = (net: Network, id: string, p: PendingAdvance | null) =>
  p ? write(pendKey(net, id), p) : localStorage.removeItem(pendKey(net, id));

const lastKey = (net: Network, id: string) => `keystub.lastpunch.${net}.${id}`;
export const getLastPunch = (net: Network, id: string) => read<number[] | null>(lastKey(net, id), null);
export const setLastPunch = (net: Network, id: string, p: number[]) => write(lastKey(net, id), p);

export const getNetwork = () => read<Network>("keystub.network", "mainnet");
export const setNetwork = (n: Network) => write("keystub.network", n);
