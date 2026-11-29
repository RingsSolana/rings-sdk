// The account must come out exactly as on rings.run: the expected values below were made by the site's own code.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519";
import { b64, base58, fromBase58 } from "../src/codec.js";
import { accountKeys, keyHostOf, keyMessage, loginMessage } from "../src/keys.js";

const wallet = "9fVKBGgLrqNrSiKGnbWyCeCUjUXJmuPuddVrN3u5KkkG";
const signature = Uint8Array.from({ length: 64 }, (_, i) => (i * 7 + 3) & 0xff);

test("the account's keys from a key signature", () => {
  const k = accountKeys(wallet, signature);
  assert.equal(base58(ed25519.getPublicKey(k.account)), "HyQZsTwHetu7CWzxkM8MYPGnqfoyxkLyvvgP3ALYXukM");
  assert.equal(b64(k.x25519Public), "hSawpToyq1LYwZsj0KYdBcr4mJf1NgF5x8p1gK5j2h0=");
  assert.equal(b64(k.edPublic), "mb0kuQp0kHbckRQeVXzGp25tH3ieRnYiVokluQgO2Mo=");
});

test("the messages the wallet signs", () => {
  assert.equal(
    keyMessage("rings.run", wallet),
    `Rings key v1\n\nDomain: rings.run\nWallet: ${wallet}\n\nSign to unlock your Rings keys on this device.\nThis signature stays in your browser and moves no funds.\nNever sign this message on any other site.`,
  );
  assert.equal(
    loginMessage({ domain: "rings.run", wallet, nonce: "n1", issuedAt: "2026-11-29T00:00:00.000Z", x25519: "x", ed25519: "e", account: "a" }),
    `rings.run wants you to sign in to Rings with your Solana account:\n${wallet}\n\nSign in to Rings. This moves no funds and costs nothing.\n\nNonce: n1\nIssued At: 2026-11-29T00:00:00.000Z\nMessaging key: x\nMessage signing key: e\nAccount key: a`,
  );
});

test("every Rings site uses rings.run's keys", () => {
  for (const host of ["rings.run", "otc.rings.run", "dex.rings.run", "launch.rings.run", "terminal.rings.run", "api.rings.run"]) assert.equal(keyHostOf(host), "rings.run");
});

test("a short signature is refused", () => {
  assert.throws(() => accountKeys(wallet, signature.subarray(0, 32)), /64-byte/);
});

test("base58 both ways, leading zeros kept", () => {
  for (const bytes of [new Uint8Array([0, 0, 1, 2, 255]), new Uint8Array(32).fill(7), new Uint8Array([0])]) assert.deepEqual(fromBase58(base58(bytes)), bytes);
});
