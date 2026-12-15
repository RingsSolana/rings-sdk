// balance reads offline, against a fake indexer + rpc with a few made up deposits
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { getAddressDecoder, getAddressEncoder, type Address } from "@solana/kit";
import { SHIELDED_POOL_PROGRAM_ID, SOL_MINT } from "@heliuslabs/spr";
import { getSplAssetCounterAddress, getSplAssetRegistryAddress } from "@heliuslabs/spr/addresses";
import { encodeOutputData, encodeProofless } from "@heliuslabs/spr/internal";
import { EncryptedScheme, Utxo } from "@heliuslabs/spr/transaction";
import { connect, keypairOf, sync, type Network } from "../src/chain.js";

const newMint = () => getAddressDecoder().decode(randomBytes(32));

// pool account: tag, fields from byte 8
function account(size: number, tag: number, id: bigint, mint?: Address) {
  const data = new Uint8Array(size);
  data[0] = tag;
  if (mint) data.set(getAddressEncoder().encode(mint), 8);
  new DataView(data.buffer).setBigUint64(size - 8, id, true);
  return { owner: SHIELDED_POOL_PROGRAM_ID, data };
}

async function pool(network: Network = "devnet", seed: Uint8Array = randomBytes(32)) {
  const me = keypairOf(seed);
  const coins: Address[] = [];
  const deposits: { slot: bigint }[] = [];
  const squatted = new Set<Address>();
  const floors: (bigint | undefined)[] = [];
  const counted: bigint[] = [];
  const registry = (mint: Address) => account(48, 5, BigInt(coins.indexOf(mint) + 2), mint);
  const client = await connect(network, "key");
  const p = {
    floors,
    counted,
    unlisted: undefined as Address | undefined,
    register(mint = newMint()) {
      coins.push(mint);
      return mint;
    },
    async squat(mint: Address) {
      squatted.add(await getSplAssetRegistryAddress(mint));
    },
    deposit(asset: Address, amount: bigint) {
      const blinding = new Uint8Array([0, ...randomBytes(31)]) as never;
      const hash = new Utxo({ owner: me.signingPublicKey(), asset, amount, blinding }).hash(me.nullifierPublicKey(), 0 as never);
      const slot = BigInt(deposits.length + 1);
      const payload = encodeOutputData(EncryptedScheme.proofless, encodeProofless({ owner: me.shieldedAddress().ownerHash(), blinding, asset, amount }), "plaintext");
      const outputSlot = { viewTag: me.shieldedAddress().confidentialViewTag(), payload, outputContext: { hash, tree: client.tree, leafIndex: slot } };
      const txSignature = "1".repeat(63) + slot;
      deposits.push({ slot, signature: txSignature, outputs: [{ slot, txSignature, outputSlot }] } as never);
    },
    async read(mints: Address[] = []) {
      const { wallet } = await sync(client, seed, mints);
      return Object.fromEntries(wallet.balances(true).filter((b) => b.amount).map((b) => [b.mint, b.amount]));
    },
  };
  const page = (data: unknown[]) => ({ context: { blockTime: 1n, slot: BigInt(deposits.length) }, data, paginationToken: null });
  Object.assign(client, {
    getShieldedTransactionsByTags: async () => page([]),
    getShieldedTransactionsByNullifiers: async () => page([]),
    getEncryptedUtxosByTags: async (r: { filters?: { slot?: { gt: bigint } } }) => {
      const floor = r.filters?.slot?.gt;
      floors.push(floor);
      return page(deposits.filter((d) => floor === undefined || d.slot > floor));
    },
    getMultipleAccounts: async (list: Address[]) => {
      const found = new Map(await Promise.all(coins.map(async (m) => [await getSplAssetRegistryAddress(m), registry(m)] as const)));
      return list.map((a) => (squatted.has(a) ? { owner: "11111111111111111111111111111111", data: new Uint8Array(0) } : (found.get(a) ?? null)));
    },
    solanaRpc: {
      getAccountInfo: (a: Address, o: { minContextSlot: bigint }) => ({
        send: async () => {
          assert.equal(a, await getSplAssetCounterAddress());
          counted.push(o.minContextSlot);
          return { value: { data: [Buffer.from(account(16, 6, BigInt(coins.length + 2)).data).toString("base64"), "base64"] } };
        },
      }),
      getProgramAccounts: () => ({
        send: async () =>
          coins.filter((m) => m !== p.unlisted).map((m) => ({ pubkey: m, account: { owner: SHIELDED_POOL_PROGRAM_ID, data: [Buffer.from(registry(m).data).toString("base64"), "base64"] } })),
      }),
    },
  });
  return p;
}

test("deposit in an asset missing from the rpc's list shows up on the next read", async () => {
  const p = await pool();
  const coin = p.register();
  p.deposit(SOL_MINT, 42n);
  p.deposit(coin, 9n);
  p.unlisted = coin;
  assert.deepEqual(await p.read(), { [SOL_MINT]: 42n });
  p.unlisted = undefined;
  assert.deepEqual(await p.read(), { [SOL_MINT]: 42n, [coin]: 9n });
  p.deposit(SOL_MINT, 1n);
  assert.deepEqual(await p.read(), { [SOL_MINT]: 43n, [coin]: 9n });
  assert.equal(p.floors.at(-1), 2n); // only what came after the second read
  assert.deepEqual(p.counted, [2n]); // coins counted once, at the slot the balance was read to
});

test("asking for a mint doesn't need the list", async () => {
  const p = await pool();
  const coin = p.register();
  p.deposit(coin, 9n);
  p.unlisted = coin;
  assert.deepEqual(await p.read(), {});
  assert.deepEqual(await p.read([coin]), { [coin]: 9n });
});

test("lamports sent to a registry address don't break reads", async () => {
  const p = await pool();
  const coin = p.register();
  const other = newMint();
  p.deposit(coin, 9n);
  await p.squat(other);
  assert.deepEqual(await p.read([other, coin]), { [coin]: 9n });
});

test("same key on mainnet + devnet: separate balances and asset ids", async () => {
  const seed = randomBytes(32);
  const coin = newMint();
  const [main, dev] = [await pool("mainnet", seed), await pool("devnet", seed)];
  main.register(coin);
  dev.register();
  dev.register(coin);
  main.deposit(coin, 5n);
  dev.deposit(coin, 7n);
  assert.deepEqual([await main.read([coin]), await dev.read([coin])], [{ [coin]: 5n }, { [coin]: 7n }]);
});
