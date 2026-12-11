// The pool account and what it signs must come out exactly as on the DEX: the expected values were made by its code.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bytesToHex } from "@noble/hashes/utils";
import { addressOf, digests, perpsKey, poolKey, sign } from "../src/perps.js";

const signature = Uint8Array.from({ length: 64 }, (_, i) => (i * 7 + 3) & 0xff);
const perps = perpsKey(signature);
const key = poolKey(perps, 999);
const account = addressOf(key);
const pool = { chainId: 999, pool: "0x1443C50277414F3edB2eC4C4632750beB36F4eCa", usdcDomain: "0x70a72998ad787d1a9152a8f88ccfe0766b1cb293b6b4011b34523035da10b0a3" };

test("the perps key and the pool account on each network", () => {
  assert.equal(bytesToHex(perps), "f3569758927a723bc418cc42061ead08457ef262d2af809c299781dfb689c482");
  assert.equal(account, "0x1e290050F38103A8BB54e11b0D445C1A8a1f5B8c");
  assert.equal(addressOf(poolKey(perps, 998)), "0xDc431a4CBa50D7944ce7ff6b0Fa9026f56970BaB");
  assert.throws(() => poolKey(perps, 1), /No perps pool/);
});

test("an order", () => {
  const order = { account, market: 5, isBuy: true, reduceOnly: false, lots: 150n, limitPx: 142_500_000n, triggerPx: 0n, triggerAbove: false, nonce: 1796748548000123n, deadline: 1796748608n };
  assert.equal(
    sign(key, digests.order(pool, order)),
    "0x488117e9f6ddce86bc85510a98ad2f9d6abde4a4b4a9353dd5be07a4cbe8e8c15e5d2e025d4be1cd2a3c27e72c37b42c7dcfd68c275fd9c0c11bc47e039c3f5c1b",
  );
});

test("a cancel, a withdrawal, a view and a deposit", () => {
  const nonce = 1796748548000123n;
  const cancel = { account, word: nonce >> 8n, mask: 1n << (nonce & 255n), fee: 10_000n, deadline: 1796749148n };
  assert.equal(
    sign(key, digests.cancel(pool, cancel)),
    "0xcc07a877b93470dd44e674236c4fb7939db04efda0705d4078f3d0b038afb454117ede51c2febefcb55a6a0282c785dcedda18e30c4303301edd3f3e4176593f1c",
  );
  const withdraw = { account, amount: 25_000_000n, to: "0x5a0b54d5dc17e0aadc383d2db43b0a0d3e029c4c", nonce: 1796748548000999n, deadline: 1796749148n };
  assert.equal(
    sign(key, digests.withdraw(pool, withdraw)),
    "0x63206ade66f2acbc76d039f836a40f753478e85041295f5087c6eea2931b734f2cf9d0162674cd4e1dc167bfdbffe59147a31a32c1f37d17b15ab05b8e1556121b",
  );
  assert.equal(
    sign(key, digests.view(pool, account, 1796759348n)),
    "0x71e48d7886bb13767dd5e79d7601db691af4c422691cff8b5e60f8782e9f76a12c4c9cc18c930293cf502614a7f2e3809d29ac7175bd98fc172739756ba7e1301b",
  );
  const deposit = { account, salt: `0x${"ab".repeat(32)}`, from: account, amount: 50_000_000n, validAfter: 0n, validBefore: 1796755748n };
  assert.equal(
    sign(key, digests.deposit(pool, deposit)),
    "0x0357b96393578ddd86944bc04f7c408fde6ed0f4ac8fad5214577fadf720cdec6ddb85348ef1ed64f734f52ed177c1a095bb626899cf70d25005a41102dda8ad1b",
  );
});
