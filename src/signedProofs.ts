// The Helius prover signs every proof now, but the older pool program rejects a payment that carries a signature. So we
// simulate a payment that can never land to see wich program is deployed, and leave the signature out until it reads it.
import {
  address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
} from "@solana/kit";
import type { Bytes65 } from "@heliuslabs/spr";
import type { SprClient } from "@heliuslabs/spr/client";
import { ProofAttestation, SOL_INTERFACE, transactInstruction } from "@heliuslabs/spr/interface";

// a "yes" is cached for 10 min, a "no" gets asked again on every payment
const YES_MS = 600_000;

// expired zero payment with an empty signature, paid by the pool's own SOL account so no key could ever sign it
async function probe(tree: Address) {
  const one = new Uint8Array(32).fill(1, 31);
  const ix = await transactInstruction({
    payer: SOL_INTERFACE,
    ownerSigners: [],
    inputTree: tree,
    outputTree: tree,
    data: {
      expiryUnixTs: 0n,
      txViewingPk: new Uint8Array(33),
      salt: new Uint8Array(16),
      interfaceTransfers: [],
      outputs: [{ utxoHash: one, ownerTag: { kind: "inline", value: new Uint8Array(32) } }],
      messages: [],
      privateTxHash: one,
      circuit: { kind: "confidentialSigner", inputs: 1, outputs: 1, publicAssetSlots: 1 },
      proof: { a: new Uint8Array(32), b: new Uint8Array(128), c: new Uint8Array(32) },
      inputs: [{ nullifierHash: one, treeIndex: 0 }],
      treeContexts: [{ utxoTreeRootIndex: 0, nullifierTreeRootIndex: 0 }],
      attestation: ProofAttestation.secp256k1(new Uint8Array(65) as Bytes65),
    },
  } as never);
  const tx = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(SOL_INTERFACE), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 0n }, m),
    (m) => appendTransactionMessageInstructions([ix], m),
  );
  return getBase64EncodedWireTransaction(compileTransaction(tx));
}

/** Whether the pool program on this network reads signed proofs. Throws if it didn't answer at all. */
export async function readsSignedProofs(client: Pick<SprClient, "solanaRpc" | "commitment" | "tree">): Promise<boolean> {
  const { value } = await client.solanaRpc
    .simulateTransaction(await probe(client.tree), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: client.commitment })
    .send({ abortSignal: AbortSignal.timeout(8_000) });
  const refused = (value.err as { InstructionError?: readonly unknown[] } | null)?.InstructionError;
  if (!refused) throw new Error("the pool program didn't answer");
  return refused[1] !== "InvalidInstructionData";
}

/**
 * Wraps `client` so its payments leave out the signature while the pool program can't read it. If the check fails the
 * last answer stands, and before the first answer proofs go out as the prover made them.
 */
export function matchPool<T extends SprClient>(client: T): T {
  const prove = client.proveTransact.bind(client);
  let reads: boolean | undefined;
  let askedAt = 0;
  let asking: Promise<unknown> | undefined;
  const ask = () =>
    (asking ??= readsSignedProofs(client)
      .catch(() => readsSignedProofs(client))
      .then((yes) => {
        reads = yes;
        askedAt = Date.now();
      })
      .catch(() => undefined)
      .finally(() => (asking = undefined)));
  client.proveTransact = async (...args) => {
    // runs while the proof is being made so it doesnt add any wait
    const [data] = await Promise.all([prove(...args), reads && Date.now() - askedAt < YES_MS ? undefined : ask()]);
    if (!data.attestation || reads !== false) return data;
    const { attestation: _, ...unsigned } = data;
    return Object.freeze(unsigned);
  };
  return client;
}
