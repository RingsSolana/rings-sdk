import { ed25519, x25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha2";
import { utf8 } from "./codec.js";

// Both messages must match the ones rings.run asks wallets to sign, byte for byte: the same wallet then opens the same
// Rings account and private balance here and on the site.

export function keyMessage(domain: string, wallet: string): string {
  return [
    "Rings key v1",
    "",
    `Domain: ${domain}`,
    `Wallet: ${wallet}`,
    "",
    "Sign to unlock your Rings keys on this device.",
    "This signature stays in your browser and moves no funds.",
    "Never sign this message on any other site.",
  ].join("\n");
}

export function loginMessage(f: { domain: string; wallet: string; nonce: string; issuedAt: string; x25519: string; ed25519: string; account: string }): string {
  return [
    `${f.domain} wants you to sign in to Rings with your Solana account:`,
    f.wallet,
    "",
    "Sign in to Rings. This moves no funds and costs nothing.",
    "",
    `Nonce: ${f.nonce}`,
    `Issued At: ${f.issuedAt}`,
    `Messaging key: ${f.x25519}`,
    `Message signing key: ${f.ed25519}`,
    `Account key: ${f.account}`,
  ].join("\n");
}

export interface AccountKeys {
  /** Seed of the key that owns the private balance. */
  account: Uint8Array;
  x25519Public: Uint8Array;
  edPublic: Uint8Array;
}

/** The account's keys from the wallet's signature over keyMessage. */
export function accountKeys(wallet: string, signature: Uint8Array): AccountKeys {
  if (signature.length !== 64) throw new Error("expected a 64-byte Ed25519 signature");
  const root = hkdf(sha256, signature, utf8("rings/root/v1"), utf8(wallet), 32);
  const expand = (info: string) => hkdf(sha256, root, undefined, utf8(info), 32);
  return {
    account: expand("rings/account/v1"),
    x25519Public: x25519.getPublicKey(expand("rings/msg/x25519/v1")),
    edPublic: ed25519.getPublicKey(expand("rings/msg/ed25519/v1")),
  };
}

/** The site whose keys a host uses: the Rings sites all share rings.run's. */
export const keyHostOf = (host: string) => host.toLowerCase().replace(/^(otc\.|launch\.|dex\.|terminal\.|api\.)/, "");
