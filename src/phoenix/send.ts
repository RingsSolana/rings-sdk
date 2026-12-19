// signs ixs with raw ed25519 seeds and sends over plain json-rpc
import { ed25519 } from "@noble/curves/ed25519";
import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Instruction,
  type Transaction,
} from "@solana/kit";
import { base58, fromB64 } from "../codec.js";

export type Rpc = <T>(method: string, params: unknown[]) => Promise<T>;
type Failed = Error & { status?: number; data?: unknown };
type Status = { confirmationStatus?: string; err: unknown } | null;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function jsonRpc(url: string): Rpc {
  let id = 0;
  return async <T>(method: string, params: unknown[]) => {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    if (!res.ok) throw Object.assign(new Error(`RPC ${method} failed (${res.status})`), { status: res.status });
    const body = (await res.json()) as { result?: T; error?: { message?: string; data?: unknown } };
    if (body.error) throw Object.assign(new Error(body.error.message ?? `RPC ${method} failed`), { data: body.error.data });
    return body.result as T;
  };
}

// a real node rejection has `data`, without it there was no answer
const unanswered = (e: Failed) => !("data" in e) && (!e.status || e.status === 429 || e.status >= 500);

/**
 * Retries when there's no answer. A tx is resent as the same bytes (can't run twice) and returns its signature,
 * `confirm` decides whether it landed. `open` is the tx that went out and isn't settled yet.
 */
export function steady(rpc: Rpc): { rpc: Rpc; open: () => string | null } {
  let open: string | null = null;
  const send = async (params: unknown[]): Promise<string> => {
    const signature = base58(fromB64(params[0] as string).slice(1, 65));
    let maybe = false;
    for (let i = 1; ; i++) {
      try {
        await rpc("sendTransaction", params);
        return signature;
      } catch (err) {
        const e = err as Failed;
        if (/already been processed/i.test(e.message) || (maybe && (!unanswered(e) || i >= 3))) return signature;
        if (!unanswered(e) || (e.status === 429 && i >= 3)) throw e;
        // a 429 never reaches the chain
        if (e.status !== 429) maybe = true;
        if (i >= 3) return signature;
        await sleep((e.status === 429 ? 1500 : 700) * i);
      }
    }
  };
  const read = async <T>(method: string, params: unknown[]): Promise<T> => {
    for (let i = 1; ; i++) {
      try {
        return await rpc<T>(method, params);
      } catch (e) {
        if (!unanswered(e as Failed) || i >= 3) throw e;
        await sleep(((e as Failed).status === 429 ? 1500 : 600) * i);
      }
    }
  };
  return {
    open: () => open,
    rpc: async <T>(method: string, params: unknown[]): Promise<T> => {
      if (method === "sendTransaction") {
        open = await send(params);
        return open as T;
      }
      const r = await read<T>(method, params);
      if (method === "getSignatureStatuses") {
        const st = (r as { value?: Status[] }).value?.[0];
        if (st && (st.err || (st.confirmationStatus && st.confirmationStatus !== "processed"))) open = null;
      }
      return r;
    },
  };
}

const COMPUTE_BUDGET = address("ComputeBudget111111111111111111111111111111");

function budget(units: number, microLamports: bigint): Instruction[] {
  const limit = new Uint8Array(5), price = new Uint8Array(9);
  limit[0] = 2;
  price[0] = 3;
  new DataView(limit.buffer).setUint32(1, units, true);
  new DataView(price.buffer).setBigUint64(1, microLamports, true);
  return [limit, price].map((data) => ({ programAddress: COMPUTE_BUDGET, accounts: [], data }));
}

const publicKey = (seed: Uint8Array): Address => address(base58(ed25519.getPublicKey(seed)));

export interface Lifetime {
  blockhash: string;
  lastValidBlockHeight: bigint;
}

export async function latestLifetime(rpc: Rpc): Promise<Lifetime> {
  const r = await rpc<{ value: { blockhash: string; lastValidBlockHeight: number } }>("getLatestBlockhash", [{ commitment: "confirmed" }]);
  return { blockhash: r.value.blockhash, lastValidBlockHeight: BigInt(r.value.lastValidBlockHeight) };
}

// tx paid and signed by the seed alone
export function compileSigned(seed: Uint8Array, life: Lifetime, ixs: readonly Instruction[]): { wire: string; signature: string } {
  const payer = publicKey(seed);
  const tx = compileTransaction(
    pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(payer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: life.blockhash as never, lastValidBlockHeight: life.lastValidBlockHeight }, m),
      (m) => appendTransactionMessageInstructions(ixs, m),
    ),
  );
  const signature = ed25519.sign(tx.messageBytes as unknown as Uint8Array, seed);
  return { wire: getBase64EncodedWireTransaction({ ...tx, signatures: { ...tx.signatures, [payer]: signature } } as Transaction as never), signature: base58(signature) };
}

// send once and wait for "confirmed", throws the program error if it fails
export async function sendIxs(rpc: Rpc, seed: Uint8Array, ixs: readonly Instruction[], o: { computeUnits: number; microLamports: bigint }): Promise<string> {
  const life = await latestLifetime(rpc);
  const { wire, signature } = compileSigned(seed, life, [...budget(o.computeUnits, o.microLamports), ...ixs]);
  await rpc("sendTransaction", [wire, { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 3 }]);
  await confirm(rpc, signature, life);
  return signature;
}

// nodes are a bit out of sync, so a tx only counts as expired this many blocks past its last one (plus a couple more checks)
const LATE_BLOCKS = 20n;
const LATE_LOOKS = 2;

export async function confirm(rpc: Rpc, signature: string, life: Lifetime): Promise<void> {
  const until = Date.now() + 90_000;
  for (let late = 0; ; ) {
    // undefined = no answer
    const st = await rpc<{ value: Status[] }>("getSignatureStatuses", [[signature], { searchTransactionHistory: late > 0 }]).then(
      (r) => r.value[0] ?? null,
      (e: Failed) => {
        if (!unanswered(e) || Date.now() > until) throw e;
      },
    );
    if (st?.err) throw Object.assign(new Error(`Transaction failed: ${JSON.stringify(st.err)}`), { signature, err: st.err });
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return;
    if (st) late = 0;
    if (st === null && late >= LATE_LOOKS) throw Object.assign(new Error("Transaction expired before landing"), { signature });
    if (Date.now() > until && !late) throw Object.assign(new Error("Transaction not confirmed in time"), { signature });
    const height = st ? null : await rpc<number>("getBlockHeight", [{ commitment: "confirmed" }]).catch(() => null);
    if (height != null && BigInt(height) > life.lastValidBlockHeight + LATE_BLOCKS) late++;
    await sleep(1000);
  }
}
