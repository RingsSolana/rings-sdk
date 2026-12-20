import { ed25519 } from "@noble/curves/ed25519";
import { address } from "@solana/kit";
import { ShieldedAddress } from "@heliuslabs/spr";
import { Api } from "./api.js";
import { b64, base58, fromB64, fromBase58, utf8 } from "./codec.js";
import { accountKeys, keyHostOf, keyMessage, loginMessage } from "./keys.js";
import { FEE_FLOAT, SOL, addressOf, connect, decimalsOf, deposit, keypairOf, mergeFor, plainUtxos, privateTransfer, publicSol, rpcUrl, sendSol, signedDeposit, sync, withdraw, type Client, type Network, type Sent } from "./chain.js";
import { Dex, type Payer } from "./dex.js";
import { Launch } from "./launch.js";
import { Bridge } from "./bridge.js";
import { Liquidity } from "./liquidity.js";
import { PERPS_KEY_MESSAGE, Perps, perpsKey, phoenix } from "./perps.js";
import { Webhooks } from "./webhooks.js";

export interface ConnectOptions {
  /** wallet secret key, 64 bytes or base58. never leaves this process */
  secretKey: Uint8Array | string;
  /** used to read and prove the private balance, Rings never sees it */
  heliusKey: string;
  network?: Network;
  /** Rings API base url. mainnet is rings.run, a devnet copy runs elsewhere */
  api?: string;
}

export interface Holding {
  mint: string;
  amount: bigint;
}

/** A signed in Rings account, same account and private balance the wallet has on rings.run. */
export class Rings {
  readonly dex: Dex;
  readonly launch: Launch;
  readonly bridge: Bridge;
  readonly liquidity: Liquidity;
  readonly perps: Perps;
  readonly webhooks: Webhooks;

  private constructor(
    readonly wallet: string,
    private readonly seed: Uint8Array,
    private readonly account: Uint8Array,
    readonly api: Api,
    readonly client: Client,
    readonly network: Network,
    rpc: string,
  ) {
    const payer: Payer = {
      address: this.address,
      wallet,
      holds: async (mint) => (await this.balance([mint])).find((h) => h.mint === mint)?.amount ?? 0n,
      ready: (want) => this.readyToPay(want),
      pay: (to, mint, amount) => this.payPrivately(to, mint, amount),
      signDeposit: (fromSeed, to, mint, amount) => signedDeposit(client, { fromSeed, to: ShieldedAddress.fromBytes(fromB64(to)), mint: address(mint), amount }),
    };
    this.dex = new Dex(api, network, payer);
    this.launch = new Launch(api, payer);
    this.bridge = new Bridge(api, network, payer);
    this.liquidity = new Liquidity(api, payer);
    const perpsSignature = ed25519.sign(utf8(PERPS_KEY_MESSAGE), seed);
    this.perps = new Perps(api, payer, perpsKey(perpsSignature), network === "mainnet" ? phoenix(rpc) : null);
    perpsSignature.fill(0);
    this.webhooks = new Webhooks(api);
  }

  static async connect(o: ConnectOptions): Promise<Rings> {
    const secret = typeof o.secretKey === "string" ? fromBase58(o.secretKey) : o.secretKey;
    if (secret.length !== 64) throw new Error("secretKey must be a 64-byte Solana secret key");
    const seed = secret.slice(0, 32);
    const wallet = base58(ed25519.getPublicKey(seed));
    if (wallet !== base58(secret.slice(32))) throw new Error("secretKey's two halves don't match");
    const network = o.network ?? "mainnet";
    const api = new Api(o.api ?? "https://rings.run");

    const keySignature = ed25519.sign(utf8(keyMessage(keyHostOf(api.host), wallet)), seed);
    const keys = accountKeys(wallet, keySignature);
    keySignature.fill(0);

    // both the wallet and the account key sign in, rings only binds an account key whose holder signed for it
    const { nonce, issuedAt } = await api.post<{ nonce: string; issuedAt: string }>("/api/auth/nonce");
    const message = loginMessage({ domain: api.host, wallet, nonce, issuedAt, x25519: b64(keys.x25519Public), ed25519: b64(keys.edPublic), account: addressOf(keys.account) });
    await api.post("/api/auth/verify", {
      message,
      signature: base58(ed25519.sign(utf8(message), seed)),
      accountSignature: base58(ed25519.sign(utf8(message), keys.account)),
    });
    return new Rings(wallet, seed, keys.account, api, await connect(network, o.heliusKey), network, rpcUrl(network, o.heliusKey));
  }

  /** Shielded address other Rings accounts pay this one at. */
  get address(): string {
    return b64(keypairOf(this.account).shieldedAddress().toBytes());
  }

  /** Public key that owns the private balance, also pays its tx fees. */
  get accountKey(): string {
    return addressOf(this.account);
  }

  /** What's in the private balance. SOL is always listed, plus any `mints` you pass even if there's none of it. */
  async balance(mints: string[] = []): Promise<Holding[]> {
    const { wallet } = await sync(this.client, this.account, mints.map((m) => address(m)));
    const held = wallet.balances(true).map((b) => ({ mint: String(b.mint), amount: b.amount }));
    for (const m of [SOL, ...mints]) if (!held.some((h) => h.mint === m)) held.push({ mint: m, amount: 0n });
    return held;
  }

  /** Deposit from the wallet into the private balance. The deposit itself is public (it shows the wallet paying in). */
  async add(mint: string, amount: bigint): Promise<Sent> {
    await this.keepFees();
    return deposit(this.client, { fromSeed: this.seed, to: keypairOf(this.account).shieldedAddress(), mint: address(mint), amount });
  }

  /** Pay another Rings account from the private balance, nothing on chain links the two. */
  async send(mint: string, amount: bigint, to: string): Promise<Sent> {
    return this.payPrivately(to, mint, amount);
  }

  /** Withdraw to a public address, the wallet by default. */
  async withdraw(mint: string, amount: bigint, to: string = this.wallet): Promise<Sent> {
    await this.mustHold(mint, amount);
    await this.keepFees();
    return withdraw(this.client, { seed: this.account, to: address(to), mint: address(mint), amount });
  }

  decimals(mint: string): Promise<number> {
    return decimalsOf(this.client, mint);
  }

  private async payPrivately(to: string, mint: string, amount: bigint): Promise<Sent> {
    await this.mustHold(mint, amount);
    await this.keepFees();
    return privateTransfer(this.client, { seed: this.account, to: ShieldedAddress.fromBytes(fromB64(to)), mint: address(mint), amount });
  }

  // merge before the first of several payments, a merge failing in between would leave the first one stuck with rings
  private async readyToPay(want: ReadonlyMap<string, bigint>) {
    const coins = [...want].map(([mint, amount]) => [address(mint), amount] as const);
    const { wallet } = await sync(this.client, this.account, coins.map(([mint]) => mint));
    for (const [mint, amount] of coins) {
      const held = plainUtxos(wallet, mint, this.client.tree).reduce((t, e) => t + e.utxo.amount, 0n);
      if (held < amount) throw new Error(`The private balance can spend ${held} of ${mint}, the payment needs ${amount}. Nothing was paid.`);
    }
    await this.keepFees();
    for (const [mint, amount] of coins) await mergeFor(this.client, this.account, mint, amount);
  }

  private async mustHold(mint: string, amount: bigint) {
    const have = (await this.balance([mint])).find((h) => h.mint === mint)?.amount ?? 0n;
    if (have < amount) throw new Error(`The private balance holds ${have} of ${mint}, this needs ${amount}. Nothing was sent.`);
  }

  // the account key pays fees for private txs, top it up from the wallet when it runs low
  private async keepFees() {
    const key = addressOf(this.account);
    const have = await publicSol(this.client, key);
    if (have < FEE_FLOAT / 2n) await sendSol(this.client, this.seed, key, FEE_FLOAT - have);
  }
}
