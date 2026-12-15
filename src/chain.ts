import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  getProgramDerivedAddress,
  getSignatureFromTransaction,
  isSolanaError,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  type Address,
  type Instruction,
  type Transaction,
} from "@solana/kit";
import { ed25519 } from "@noble/curves/ed25519";
import {
  LocalKeys,
  SHIELDED_POOL_PROGRAM_ID,
  SOL_MINT,
  ShieldedKeypair,
  SigningKey,
  Wallet,
  createSprClient,
  initializePoseidon,
  syncWallet,
  type Bytes32,
  type ShieldedAddress,
  type WalletUtxo,
} from "@heliuslabs/spr";
import { getAssociatedTokenAddress, getSplAssetCounterAddress, getSplAssetRegistryAddress, getSplAssetVaultAddress } from "@heliuslabs/spr/addresses";
import { SignedTeePolicy } from "@heliuslabs/spr/client";
import { getCreateAssociatedTokenAccountInstructionAsync, getCreateSplInterfaceInstructionAsync } from "@heliuslabs/spr/instructions";
import { DepositAsset, TransactWithdrawal, decodeSplAssetCounter, decodeSplAssetRegistry, depositInstruction, selectSppShape, transactInstruction } from "@heliuslabs/spr/interface";
import { AssetRegistry, ConfidentialTransfer, ProofInputUtxo, WithdrawalTarget, type Utxo } from "@heliuslabs/spr/transaction";
import { base58 } from "./codec.js";
import { matchPool } from "./signedProofs.js";

export type Network = "mainnet" | "devnet";
export type Client = Awaited<ReturnType<typeof createSprClient>>;

export const SOL = SOL_MINT as string;
/** SOL the account key keeps for tx fees */
export const FEE_FLOAT = 15_000_000n;

const HELIUS: Record<Network, string> = { mainnet: "https://mainnet.helius-rpc.com", devnet: "https://devnet.helius-rpc.com" };
export const rpcUrl = (network: Network, heliusKey: string) => `${HELIUS[network]}/?api-key=${encodeURIComponent(heliusKey)}`;
const SYSTEM_PROGRAM = address("11111111111111111111111111111111");

let poseidon: Promise<void> | undefined;
// the tree address is the same on every network, so per-network state goes by this instead
const networkOf = new WeakMap<Client, Network>();

export async function connect(network: Network, heliusKey: string): Promise<Client> {
  await (poseidon ??= initializePoseidon());
  const host = HELIUS[network];
  const key = encodeURIComponent(heliusKey);
  const client = await createSprClient({
    solanaRpcUrl: rpcUrl(network, heliusKey),
    indexerUrl: `${host}/v1/spr?api-key=${key}`,
    proverUrl: `${host}/v1/spr?api-key=${key}`,
    proofDataSource: "prover",
    proverTee: SignedTeePolicy.forNetwork(network),
  });
  networkOf.set(client, network);
  return matchPool(client);
}

export const keypairOf = (seed: Uint8Array) => ShieldedKeypair.fromKeypair(SigningKey.fromEd25519Bytes(seed.slice() as Bytes32));
export const addressOf = (seed: Uint8Array) => address(base58(ed25519.getPublicKey(seed)));

interface Lifetime {
  blockhash: string;
  lastValidBlockHeight: bigint;
}

async function lifetime(client: Client): Promise<Lifetime> {
  const { value } = await client.solanaRpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  return { blockhash: value.blockhash, lastValidBlockHeight: value.lastValidBlockHeight };
}

function compile(version: 0 | 1, payer: Address, life: Lifetime, instructions: readonly Instruction[]): Transaction {
  const base = pipe(
    createTransactionMessage({ version: version as 1 }),
    (m) => setTransactionMessageFeePayer(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: life.blockhash as never, lastValidBlockHeight: life.lastValidBlockHeight }, m),
  );
  // private txs prove + settle in one go, needs more CU and loaded account data than the defaults
  const configured = version === 1 ? setTransactionMessageConfig({ computeUnitLimit: 450_000, loadedAccountsDataSizeLimit: 64 * 1024 * 1024 }, base) : base;
  return compileTransaction(appendTransactionMessageInstructions(instructions, configured) as never) as Transaction;
}

function signed(tx: Transaction, seeds: Uint8Array[]): Transaction {
  const signatures: Record<string, Uint8Array | null> = { ...(tx.signatures as Record<string, Uint8Array | null>) };
  for (const seed of seeds) signatures[base58(ed25519.getPublicKey(seed))] = ed25519.sign(tx.messageBytes as unknown as Uint8Array, seed);
  return { ...tx, signatures } as Transaction;
}

export interface Sent {
  signature: string;
  slot: bigint;
}

async function send(client: Client, tx: Transaction): Promise<Sent> {
  const signature = await client.solanaRpc
    .sendTransaction(getBase64EncodedWireTransaction(tx as never) as never, { encoding: "base64", preflightCommitment: "confirmed" })
    .send();
  // spr's default doubles the wait each time, a steady 400ms notices a landed tx sooner
  const slot = await client.confirmTransaction(signature, { poll: { numRetries: 150, delayMs: 400n, maxDelayMs: 400n } });
  return { signature, slot };
}

export async function mintInfo(client: Client, mint: Address) {
  const { value } = await client.solanaRpc.getAccountInfo(mint, { encoding: "base64" }).send();
  if (!value) throw new Error(`no mint at ${mint}`);
  const data = Buffer.from((value.data as unknown as [string, string])[0], "base64");
  return { tokenProgram: value.owner as Address, decimals: data[44]! };
}

export async function decimalsOf(client: Client, mint: string) {
  return mint === SOL ? 9 : (await mintInfo(client, address(mint))).decimals;
}

export async function publicSol(client: Client, who: Address) {
  return (await client.solanaRpc.getBalance(who).send()).value;
}

// registrations never change once made, safe to cache
const registered = new Map<string, ReturnType<typeof decodeSplAssetRegistry>>();

async function registryOf(client: Client, mints: Address[]): Promise<AssetRegistry> {
  const registry = new AssetRegistry();
  const key = (m: Address) => `${networkOf.get(client)}:${m}`;
  const wanted = [...new Set(mints)].filter((m) => m !== SOL_MINT);
  const unknown = wanted.filter((m) => !registered.has(key(m)));
  for (let i = 0; i < unknown.length; i += 100) {
    const chunk = unknown.slice(i, i + 100);
    const accounts = await client.getMultipleAccounts(await Promise.all(chunk.map((m) => getSplAssetRegistryAddress(m))));
    accounts.forEach((account, j) => {
      // anyone can send lamports to a registry address and leave a system owned account there
      if (!account || account.owner !== SHIELDED_POOL_PROGRAM_ID) return;
      let found;
      try {
        found = decodeSplAssetRegistry(account.data);
      } catch {
        return;
      }
      if (found.mint === chunk[j]) registered.set(key(chunk[j]!), found);
    });
  }
  for (const m of wanted) {
    const found = registered.get(key(m));
    if (found) registry.insert(found.assetId, found.mint);
  }
  return registry;
}

// true if the pool registered assets the wallet doesn't know about by the slot it synced to. ids have no gaps, SOL is 1
async function missesCoins(client: Client, wallet: Wallet): Promise<boolean> {
  const slots = (["transactions", "proofless", "nullifiers"] as const).flatMap((s) => wallet._checkpointEntries(s).map(([, slot]) => slot));
  const minContextSlot = slots.reduce((a, b) => (a > b ? a : b), 0n);
  const { value } = await client.solanaRpc.getAccountInfo(await getSplAssetCounterAddress(), { encoding: "base64", commitment: client.commitment, minContextSlot }).send();
  const { nextId } = decodeSplAssetCounter(new Uint8Array(Buffer.from(value!.data[0], "base64")));
  return BigInt(wallet.registry.entries().length) < nextId - 1n;
}

// one wallet per key, synced incrementally. a fresh one would decrypt the key's whole history everytime
interface Ledger {
  wallet: Wallet;
  keypair: ShieldedKeypair;
  queue: Promise<unknown>;
}
const ledgers = new Map<string, Ledger>();

// with a slot the sync waits for the indexer to reach it (400ms steps, 30s max) so a send that landed there is counted
const seenAt = (slot?: bigint) => (slot === undefined ? {} : { config: { requireSlot: slot, retry: { numRetries: 75, delayMs: 400n, maxDelayMs: 400n } } });

export async function sync(client: Client, seed: Uint8Array, mints: Address[] = [], requireSlot?: bigint) {
  const id = `${networkOf.get(client)}:${addressOf(seed)}`;
  let ledger = ledgers.get(id);
  if (!ledger) {
    const keypair = keypairOf(seed);
    ledger = { wallet: new Wallet({ identity: keypair.shieldedAddress() }), keypair, queue: Promise.resolve() };
    ledgers.set(id, ledger);
  }
  const { wallet, keypair } = ledger;
  // one sync per key at a time, a registry change in the middle of a sync makes its commit fail
  const run = ledger.queue.then(async () => {
    const missing = mints.filter((m) => {
      try {
        wallet.registry.assetId(m);
        return false;
      } catch {
        return true;
      }
    });
    if (missing.length) for (const [assetId, mint] of (await registryOf(client, missing)).entries()) if (mint !== SOL_MINT) wallet.ensureAsset(assetId, mint);
    const { unknownAssetIds, unknownAssetFields } = await syncWallet({ wallet, keys: LocalKeys.fromKeypair(keypair, client.proofService), client: client as never, ...seenAt(requireSlot) });
    // utxos in assets missing from the RPC's list got skipped, so the next sync reads them again from the start
    if ((unknownAssetIds.length || unknownAssetFields.length) && (await missesCoins(client, wallet).catch(() => true))) ledgers.delete(id);
  });
  ledger.queue = run.catch(() => undefined);
  await run;
  return { wallet, keypair, registry: wallet.registry };
}

const transfer = (lamports: bigint, from: Address, to: Address): Instruction => {
  const data = new Uint8Array(12);
  data[0] = 2;
  new DataView(data.buffer).setBigUint64(4, lamports, true);
  return {
    programAddress: SYSTEM_PROGRAM,
    accounts: [
      { address: from, role: 3 },
      { address: to, role: 1 },
    ],
    data,
  } as Instruction;
};

// public SOL transfer, signed by fromSeed
export async function sendSol(client: Client, fromSeed: Uint8Array, to: Address, lamports: bigint) {
  const from = addressOf(fromSeed);
  return send(client, signed(compile(0, from, await lifetime(client), [transfer(lamports, from, to)]), [fromSeed]));
}

interface DepositInput {
  fromSeed: Uint8Array;
  to: ShieldedAddress;
  mint: Address;
  amount: bigint;
}

async function depositTx(client: Client, input: DepositInput): Promise<Transaction> {
  const from = addressOf(input.fromSeed);
  const depositor = createNoopSigner(from);
  const instructions: Instruction[] = [];
  let asset;
  if (input.mint === SOL_MINT) {
    asset = DepositAsset.sol();
  } else {
    const { tokenProgram } = await mintInfo(client, input.mint);
    if (!(await client.getAccount(await getSplAssetVaultAddress(input.mint)))) {
      instructions.push(await getCreateSplInterfaceInstructionAsync({ authority: depositor, mint: input.mint, tokenProgram }));
    }
    asset = DepositAsset.spl({ mint: input.mint, sourceTokenAccount: await getAssociatedTokenAddress(from, input.mint, tokenProgram), tokenProgram });
  }
  instructions.push(
    await depositInstruction({
      tree: client.tree,
      depositor,
      deposits: [{ asset, viewTag: input.to.confidentialViewTag() as Bytes32, recipientOwnerHash: input.to.ownerHash() as Bytes32, amount: input.amount }],
    }),
  );
  return signed(compile(0, from, await lifetime(client), instructions), [input.fromSeed]);
}

// public SOL/tokens from a key we hold into a shielded address. opens the asset vault the first time anyone deposits it
export async function deposit(client: Client, input: DepositInput): Promise<Sent> {
  return send(client, await depositTx(client, input));
}

// same as deposit() but signed and not sent
export async function signedDeposit(client: Client, input: DepositInput): Promise<string> {
  return getBase64EncodedWireTransaction((await depositTx(client, input)) as never);
}

type Synced = Awaited<ReturnType<typeof sync>>;

// max utxos per spend, the (24, 2) shape: payment + change
export const SPEND_INPUTS = 24;
export const MERGE_INPUTS = 24;
// max merges before a spend, each one leaves 23 fewer utxos
const MERGE_ROUNDS = 4;

// unspent utxos of `mint` the default rail can prove as is (no ring, no data, same tree)
export function plainUtxos(wallet: Wallet, mint: Address, tree: Address): WalletUtxo[] {
  return wallet
    .utxos()
    .filter((e) => !e.spent && e.utxo.asset === mint && e.utxo.ringProgramId === undefined && e.dataHash === undefined && e.ringDataHash === undefined && e.utxo.data.isEmpty() && e.outputContext.tree === tree);
}

// biggest utxos until `need` is covered, then pad with the smallest leftovers (zeros first) up to the next shape's
// input count. otherwise `merge` (one spend can't hold enough) or `short`
export function pickInputs(amounts: readonly bigint[], need: bigint): { use: number[] } | { merge: number[] } | { short: bigint } {
  const all = amounts.map((_, i) => i);
  const order = (dir: 1 | -1) => (a: number, b: number) => (amounts[a]! < amounts[b]! ? -dir : amounts[a]! > amounts[b]! ? dir : a - b);
  const positive = all.filter((i) => amounts[i]! > 0n).sort(order(-1));
  let sum = 0n;
  for (let n = 1; n <= Math.min(SPEND_INPUTS, positive.length); n++) {
    sum += amounts[positive[n - 1]!]!;
    if (sum < need) continue;
    const use = positive.slice(0, n);
    const taken = new Set(use);
    const room = n < SPEND_INPUTS ? Math.min(SPEND_INPUTS, selectSppShape(n + 1, 2).inputs) - n : 0;
    return { use: [...use, ...all.filter((i) => !taken.has(i)).sort(order(1)).slice(0, room)] };
  }
  const total = positive.reduce((t, i) => t + amounts[i]!, 0n);
  return positive.length && total >= need ? { merge: positive.slice(0, MERGE_INPUTS) } : { short: total };
}

// balance + the utxos a spend of `amount` needs, merging first (MERGE_ROUNDS max) if it takes too many
async function spendInputs(client: Client, seed: Uint8Array, mint: Address, amount: bigint) {
  let synced = await sync(client, seed, [mint]);
  for (let merged = 0; ; merged++) {
    const coins = plainUtxos(synced.wallet, mint, client.tree);
    const pick = pickInputs(coins.map((e) => e.utxo.amount), amount);
    if ("use" in pick) return { ...synced, utxos: pick.use.map((i) => coins[i]!.utxo), merged };
    if ("short" in pick) throw new Error(pick.short === 0n ? `no private balance in ${mint}` : `the private balance holds ${pick.short} of ${mint}, ${amount} needed`);
    if (merged === MERGE_ROUNDS) throw new Error(`the private balance in ${mint} is split into too many UTXOs: ${MERGE_ROUNDS} merges were not enough, try again`);
    try {
      synced = await sync(client, seed, [mint], await merge(client, seed, mint, synced, pick.merge.map((i) => coins[i]!.utxo)));
    } catch (e) {
      // not the payment's own error, the payment never went out
      throw new Error(`merging the private balance's ${mint} UTXOs failed, so the payment was not sent: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
  }
}

// merge (pays nothing) until `amount` fits in one spend. call before the first of several payments, returns the merge count
export async function mergeFor(client: Client, seed: Uint8Array, mint: Address, amount: bigint): Promise<number> {
  return (await spendInputs(client, seed, mint, amount)).merged;
}

// one transfer of `utxos` back to the same key as a single utxo, key pays the fee. returns the slot
async function merge(client: Client, seed: Uint8Array, mint: Address, { keypair, registry }: Synced, utxos: readonly Utxo[]): Promise<bigint> {
  const payer = addressOf(seed);
  const self = keypair.shieldedAddress();
  const t = new ConfidentialTransfer(self, utxos.map((u) => ProofInputUtxo.fromKeypair(u, keypair)), payer);
  t.send(self, mint, utxos.reduce((sum, u) => sum + u.amount, 0n));
  const data = await client.proveTransact(t.sign(keypair, registry), [keypair]);
  const ix = await transactInstruction({ payer: createNoopSigner(payer), ownerSigners: [createNoopSigner(payer)], inputTree: client.tree, outputTree: client.tree, data });
  return (await send(client, signed(compile(1, payer, await lifetime(client), [ix]), [seed]))).slot;
}

// private transfer to another shielded address, the key pays its own fee. an error with `maybe` means the payment
// might have gone out under that signature
export async function privateTransfer(client: Client, input: { seed: Uint8Array; to: ShieldedAddress; mint: Address; amount: bigint }): Promise<Sent> {
  const { keypair, registry, utxos } = await spendInputs(client, input.seed, input.mint, input.amount);
  const payer = addressOf(input.seed);
  const t = new ConfidentialTransfer(keypair.shieldedAddress(), utxos.map((u) => ProofInputUtxo.fromKeypair(u, keypair)), payer);
  t.send(input.to, input.mint, input.amount);
  const data = await client.proveTransact(t.sign(keypair, registry), [keypair]);
  const ix = await transactInstruction({ payer: createNoopSigner(payer), ownerSigners: [createNoopSigner(payer)], inputTree: client.tree, outputTree: client.tree, data });
  const tx = signed(compile(1, payer, await lifetime(client), [ix]), [input.seed]);
  return send(client, tx).catch((e: Error) => {
    if (isSolanaError(e, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE)) throw e;
    throw Object.assign(e, { maybe: getSignatureFromTransaction(tx as never) as string });
  });
}

// withdraw to a public address (SOL) or its token account (created if missing)
export async function withdraw(client: Client, input: { seed: Uint8Array; to: Address; mint: Address; amount: bigint }): Promise<Sent> {
  const { keypair, registry, utxos } = await spendInputs(client, input.seed, input.mint, input.amount);
  const payer = addressOf(input.seed);
  const t = new ConfidentialTransfer(keypair.shieldedAddress(), utxos.map((u) => ProofInputUtxo.fromKeypair(u, keypair)), payer);
  const pre: Instruction[] = [];
  let withdrawal;
  if (input.mint === SOL_MINT) {
    t.withdraw(SOL_MINT, input.amount, WithdrawalTarget.sol({ recipient: input.to }));
    withdrawal = TransactWithdrawal.sol({ recipient: input.to });
  } else {
    const { tokenProgram } = await mintInfo(client, input.mint);
    const recipientTokenAccount = await getAssociatedTokenAddress(input.to, input.mint, tokenProgram);
    const [splTokenInterface, splInterfaceBump] = await getProgramDerivedAddress({
      programAddress: SHIELDED_POOL_PROGRAM_ID,
      seeds: [new TextEncoder().encode("spl_asset_vault"), getAddressEncoder().encode(input.mint)],
    });
    t.withdraw(input.mint, input.amount, WithdrawalTarget.spl({ recipientTokenAccount, splTokenInterface, splInterfaceBump }));
    withdrawal = TransactWithdrawal.spl({ mint: input.mint, splTokenInterface, recipientTokenAccount, tokenProgram });
    if (!(await client.getAccount(recipientTokenAccount))) {
      pre.push(await getCreateAssociatedTokenAccountInstructionAsync({ payer: createNoopSigner(payer), owner: input.to, mint: input.mint, tokenProgram }));
    }
  }
  const data = await client.proveTransact(t.sign(keypair, registry), [keypair]);
  const ix = await transactInstruction({ payer: createNoopSigner(payer), ownerSigners: [createNoopSigner(payer)], inputTree: client.tree, outputTree: client.tree, withdrawal, data });
  return send(client, signed(compile(1, payer, await lifetime(client), [...pre, ix]), [input.seed]));
}
