import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  getProgramDerivedAddress,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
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
} from "@heliuslabs/spr";
import { getAssociatedTokenAddress, getSplAssetRegistryAddress, getSplAssetVaultAddress } from "@heliuslabs/spr/addresses";
import { SignedTeePolicy } from "@heliuslabs/spr/client";
import { getCreateAssociatedTokenAccountInstructionAsync, getCreateSplInterfaceInstructionAsync } from "@heliuslabs/spr/instructions";
import { DepositAsset, TransactWithdrawal, decodeSplAssetRegistry, depositInstruction, transactInstruction } from "@heliuslabs/spr/interface";
import { AssetRegistry, ConfidentialTransfer, ProofInputUtxo, WithdrawalTarget } from "@heliuslabs/spr/transaction";
import { base58 } from "./codec.js";

export type Network = "mainnet" | "devnet";
export type Client = Awaited<ReturnType<typeof createSprClient>>;

export const SOL = SOL_MINT as string;
/** Public SOL the account key keeps to pay its network fees. */
export const FEE_FLOAT = 15_000_000n;

const HELIUS: Record<Network, string> = { mainnet: "https://mainnet.helius-rpc.com", devnet: "https://devnet.helius-rpc.com" };
const SYSTEM_PROGRAM = address("11111111111111111111111111111111");

let poseidon: Promise<void> | undefined;

export async function connect(network: Network, heliusKey: string): Promise<Client> {
  await (poseidon ??= initializePoseidon());
  const host = HELIUS[network];
  const key = encodeURIComponent(heliusKey);
  return createSprClient({
    solanaRpcUrl: `${host}/?api-key=${key}`,
    indexerUrl: `${host}/v1/spr?api-key=${key}`,
    proverUrl: `${host}/v1/spr?api-key=${key}`,
    proofDataSource: "prover",
    proverTee: SignedTeePolicy.forNetwork(network),
  });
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
  // Private transactions prove and settle in one go: they need more compute and account data than the defaults.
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
  // The SDK's default doubles its wait between checks; a steady 400 ms sees a landed transaction sooner.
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

// A mint's registration never changes once made.
const registered = new Map<string, ReturnType<typeof decodeSplAssetRegistry>>();

async function registryOf(client: Client, mints: Address[]): Promise<AssetRegistry> {
  const registry = new AssetRegistry();
  const key = (m: Address) => `${String(client.tree)}:${m}`;
  const wanted = [...new Set(mints)].filter((m) => m !== SOL_MINT);
  const unknown = wanted.filter((m) => !registered.has(key(m)));
  for (let i = 0; i < unknown.length; i += 100) {
    const chunk = unknown.slice(i, i + 100);
    const accounts = await client.getMultipleAccounts(await Promise.all(chunk.map((m) => getSplAssetRegistryAddress(m))));
    accounts.forEach((account, j) => {
      if (account) registered.set(key(chunk[j]!), decodeSplAssetRegistry(account.data));
    });
  }
  for (const m of wanted) {
    const found = registered.get(key(m));
    if (found) registry.insert(found.assetId, found.mint);
  }
  return registry;
}

// One wallet per key, brought up to date with only what's new: a fresh one decrypts the key's whole history.
interface Ledger {
  wallet: Wallet;
  keypair: ShieldedKeypair;
  queue: Promise<unknown>;
}
const ledgers = new Map<string, Ledger>();

export async function sync(client: Client, seed: Uint8Array, mints: Address[] = []) {
  const id = `${String(client.tree)}:${addressOf(seed)}`;
  let ledger = ledgers.get(id);
  if (!ledger) {
    const keypair = keypairOf(seed);
    ledger = { wallet: new Wallet({ identity: keypair.shieldedAddress() }), keypair, queue: Promise.resolve() };
    ledgers.set(id, ledger);
  }
  const { wallet, keypair } = ledger;
  // Syncs of one key run in turn: a registry change landing mid-sync makes that sync's commit refuse.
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
    await syncWallet({ wallet, keys: LocalKeys.fromKeypair(keypair, client.proofService), client: client as never });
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

/** Public SOL from one key to an address, signed by that key. */
export async function sendSol(client: Client, fromSeed: Uint8Array, to: Address, lamports: bigint) {
  const from = addressOf(fromSeed);
  return send(client, signed(compile(0, from, await lifetime(client), [transfer(lamports, from, to)]), [fromSeed]));
}

/** Public coins or SOL from a key we hold into a shielded address. Opens the coin's vault the first time anyone keeps it privately. */
export async function deposit(client: Client, input: { fromSeed: Uint8Array; to: ShieldedAddress; mint: Address; amount: bigint }) {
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
  return send(client, signed(compile(0, from, await lifetime(client), instructions), [input.fromSeed]));
}

/** From a key's private balance to another shielded address, the key paying its own network fee. */
export async function privateTransfer(client: Client, input: { seed: Uint8Array; to: ShieldedAddress; mint: Address; amount: bigint }): Promise<Sent> {
  const { wallet, keypair, registry } = await sync(client, input.seed, [input.mint]);
  const utxos = wallet.balance(input.mint).utxos;
  if (utxos.length === 0) throw new Error(`no private balance in ${input.mint}`);
  const payer = addressOf(input.seed);
  const t = new ConfidentialTransfer(keypair.shieldedAddress(), utxos.map((u) => ProofInputUtxo.fromKeypair(u, keypair)), payer);
  t.send(input.to, input.mint, input.amount);
  const data = await client.proveTransact(t.sign(keypair, registry), [keypair]);
  const ix = await transactInstruction({ payer: createNoopSigner(payer), ownerSigners: [createNoopSigner(payer)], inputTree: client.tree, outputTree: client.tree, data });
  return send(client, signed(compile(1, payer, await lifetime(client), [ix]), [input.seed]));
}

/** From a key's private balance to a public address (SOL) or its token account (opened when missing). */
export async function withdraw(client: Client, input: { seed: Uint8Array; to: Address; mint: Address; amount: bigint }): Promise<Sent> {
  const { wallet, keypair, registry } = await sync(client, input.seed, [input.mint]);
  const utxos = wallet.balance(input.mint).utxos;
  if (utxos.length === 0) throw new Error(`no private balance in ${input.mint}`);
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
