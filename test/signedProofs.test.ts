// payments before and after the pool program checks prover signatures
import assert from "node:assert/strict";
import { test } from "node:test";
import { getBase64Encoder, getCompiledTransactionMessageDecoder, getTransactionDecoder } from "@solana/kit";
import { SHIELDED_POOL_PROGRAM_ID } from "@heliuslabs/spr";
import { SOL_INTERFACE } from "@heliuslabs/spr/interface";
import { matchPool } from "../src/signedProofs.js";

// what each program version answers to the probe
const before = { InstructionError: [0, "InvalidInstructionData"] };
const after = { InstructionError: [0, { Custom: 7006 }] };
const attestation = { kind: "secp256k1", signature: new Uint8Array(65).fill(7) };

function open(answer: () => unknown, proof: object = { salt: 1, attestation }) {
  const asked: string[] = [];
  const client = {
    tree: "777pvSGe5LaBd9nCczvE2FXEauiwtfGJ5XRpjKyniGor",
    commitment: "confirmed",
    solanaRpc: {
      simulateTransaction: (wire: string) => ({
        send: async () => {
          asked.push(wire);
          return { value: { err: answer() } };
        },
      }),
    },
    proveTransact: async () => proof,
  };
  matchPool(client as never);
  return { pay: client.proveTransact as () => Promise<{ salt?: number; attestation?: unknown }>, asked };
}

test("old program: signature left out, asks again every payment", async () => {
  const { pay, asked } = open(() => before);
  assert.deepEqual(await pay(), { salt: 1 });
  assert.deepEqual(await pay(), { salt: 1 });
  assert.equal(asked.length, 2);
});

test("first payment after the upgrade carries it", async () => {
  let program: unknown = before;
  const { pay } = open(() => program);
  assert.equal("attestation" in (await pay()), false);
  program = after;
  assert.deepEqual(await pay(), { salt: 1, attestation });
});

test("new program: sent as proven, asks again after 10 min", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1 });
  const { pay, asked } = open(() => after);
  for (let i = 0; i < 3; i++) assert.deepEqual(await pay(), { salt: 1, attestation });
  assert.equal(asked.length, 1);
  t.mock.timers.tick(600_001);
  await pay();
  assert.equal(asked.length, 2);
});

test("no answer keeps the last one", async () => {
  const fail = () => {
    throw new Error("429");
  };
  for (const none of [fail, () => "BlockhashNotFound", () => null]) {
    let down = true;
    const { pay } = open(() => (down ? none() : before));
    assert.deepEqual(await pay(), { salt: 1, attestation });
    down = false;
    assert.deepEqual(await pay(), { salt: 1 });
    down = true;
    assert.deepEqual(await pay(), { salt: 1 });
  }
});

test("failed check is retried once", async () => {
  let asks = 0;
  const { pay } = open(() => {
    if (!asks++) throw new Error("429");
    return before;
  });
  assert.deepEqual(await pay(), { salt: 1 });
  assert.equal(asks, 2);
});

test("concurrent payments ask once", async () => {
  const { pay, asked } = open(() => before);
  assert.deepEqual(await Promise.all([pay(), pay(), pay()]), [{ salt: 1 }, { salt: 1 }, { salt: 1 }]);
  assert.equal(asked.length, 1);
});

test("prover that signs nothing", async () => {
  assert.deepEqual(await open(() => after, { salt: 2 }).pay(), { salt: 2 });
});

test("probe has no key that could sign it", async () => {
  const { pay, asked } = open(() => after);
  await pay();
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(asked[0]!));
  assert.deepEqual(Object.entries(tx.signatures), [[SOL_INTERFACE, null]]);
  const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes) as unknown as {
    staticAccounts: string[];
    instructions: { programAddressIndex: number; data: Uint8Array }[];
  };
  assert.equal(message.instructions.length, 1);
  assert.equal(message.staticAccounts[message.instructions[0]!.programAddressIndex], SHIELDED_POOL_PROGRAM_ID);
  // ends with the signature kind + 65 zero bytes
  assert.deepEqual([...message.instructions[0]!.data.slice(-66)], new Array(66).fill(0));
});
