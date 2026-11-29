// The expected signature below was made with rings.run's own signing code.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { verifyWebhook } from "../src/webhooks.js";

const secret = "whsec_3Jq8vNw0xZr5LtY2mKc7HbPd";
const body = '{"id":"evt_c2lnbmVkLXRlc3Q","type":"coin.launched","created":1795470000,"data":{"mint":"38EDdUxnJvrnDsJyB45E2W3pK26qLEjmWTvsEmMuG9ZR","symbol":"OUROBOROS"}}';
const header = "t=1795470000,v1=83eb70354544eb9b4e7c6a84e6a9fc21fd7d4f3b0736162373fa6b606c2f70c8";
const signed = (t: number) => `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
const now = () => Math.floor(Date.now() / 1000);

test("a delivery signed by Rings", () => {
  assert.equal(verifyWebhook(secret, body, header, Infinity), true);
  assert.equal(verifyWebhook(secret, body, signed(now())), true);
});

test("a changed body, another secret or an old signature", () => {
  assert.equal(verifyWebhook(secret, body.replace("OUROBOROS", "OUROBOROT"), header, Infinity), false);
  assert.equal(verifyWebhook("whsec_another", body, header, Infinity), false);
  assert.equal(verifyWebhook(secret, body, signed(now() - 600)), false);
  assert.equal(verifyWebhook(secret, body, header), false);
});

test("a malformed header", () => {
  for (const h of ["", "t=1795470000", "v1=83eb70354544eb9b", `t=x,v1=${"0".repeat(64)}`, `t=1795470000,v1=${"z".repeat(64)}`]) {
    assert.equal(verifyWebhook(secret, body, h, Infinity), false);
  }
});
