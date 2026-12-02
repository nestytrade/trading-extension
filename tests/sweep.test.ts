import {
  formatEther,
  parseEther,
  parseGwei,
  parseTransaction,
  toHex,
  type Address,
  type Hash,
  type Hex,
  type PublicClient,
} from 'viem';
import { describe, expect, it } from 'vitest';
import { SettingsStore } from '../src/background/settings';
import { EngineCore, type EngineDeps } from '../src/background/trade/engine/core';
import { TransferFlow } from '../src/background/trade/engine/transfers';
import { FeeCache } from '../src/background/trade/fees';
import type { EvmTx } from '../src/background/trade/signer';
import { OP_FEE_ORACLE, sweepFees } from '../src/background/trade/sweep';
import type { KeyValueStore } from '../src/background/vault/vault';
import { getChain } from '../src/shared/chains';
import type { TradeTicket } from '../src/shared/panel';
import { effectivePreset } from '../src/shared/settings/defaults';
import type { WalletAccount } from '../src/shared/wallet';

// Collect and Send at Max move a wallet's whole native balance: the amount plus the fee
// signed must be the balance, to the wei. The RPC is made up; the engine, its fee rules
// and its checks are the real ones.

class MemoryStore implements KeyValueStore {
  data = new Map<string, unknown>();
  async get(key: string) {
    return structuredClone(this.data.get(key));
  }
  async set(key: string, value: unknown) {
    this.data.set(key, structuredClone(value));
  }
  async remove(key: string) {
    this.data.delete(key);
  }
}

const ETHEREUM = 1;
const BNB = 56;
const ROBINHOOD = 4663;
const BASE = 8453;
// Made-up addresses for these tests only.
const HUB: Address = '0x1111111111111111111111111111111111111111';
const W1: Address = '0x2222222222222222222222222222222222222222';
const W2: Address = '0x3333333333333333333333333333333333333333';
const OUT: Address = '0x4444444444444444444444444444444444444444';

const account = (id: string, address: Address): WalletAccount => ({
  id,
  name: id,
  hidden: false,
  primary: id === 'hub',
  kind: 'derived',
  address,
});
const wallets = [account('hub', HUB), account('w1', W1), account('w2', W2)];

interface Opts {
  chainId: number;
  baseFee: bigint;
  balances: Partial<Record<Address, bigint>>;
  /** Addresses holding code. */
  code?: Address[];
  /** The node's gas estimate for a transfer. */
  estimate?: bigint;
  /** What the OP Stack oracle prices the L1 data at. */
  l1Fee?: bigint;
}

function setup(o: Opts) {
  const signed: EvmTx[] = [];
  const tickets: TradeTicket[] = [];
  const estimates: { to: Address; value: bigint }[] = [];
  const oracle: { fn: string; args: readonly unknown[] }[] = [];
  const client = {
    getBlock: async () => ({ baseFeePerGas: o.baseFee }),
    getBalance: async ({ address }: { address: Address }) => o.balances[address] ?? 0n,
    getCode: async ({ address }: { address: Address }) =>
      o.code?.includes(address) ? '0x6080604052' : '0x',
    estimateGas: async (p: { to: Address; value: bigint }) => {
      estimates.push({ to: p.to, value: p.value });
      return o.estimate ?? 21_000n;
    },
    readContract: async (p: {
      address: Address;
      functionName: string;
      args: readonly unknown[];
    }) => {
      if (p.address !== OP_FEE_ORACLE) throw new Error(`unexpected read: ${p.functionName}`);
      oracle.push({ fn: p.functionName, args: p.args });
      return p.functionName === 'getL1Fee' ? (o.l1Fee ?? 0n) : 0n;
    },
    getTransactionReceipt: async () => null,
    getTransactionCount: async () => 0,
  } as unknown as PublicClient;

  let nonce = 0;
  const settings = new SettingsStore(new MemoryStore());
  const deps = {
    vault: { listAccounts: async () => wallets, verifyPassword: async () => undefined },
    signer: {
      transaction: async (_w: unknown, tx: EvmTx) => {
        signed.push(tx);
        return toHex(signed.length - 1, { size: 32 });
      },
      permit: () => Promise.reject(new Error('no permits here')),
    },
    settings,
    routing: { best: async () => [], venue: () => undefined },
    fees: new FeeCache(),
    nonces: {
      signAndSend: async (
        _chainId: number,
        _from: Address,
        sign: (n: number) => Promise<Hex>,
        send: (raw: Hex) => Promise<Hash>,
      ) => {
        const n = nonce++;
        return { nonce: n, result: await send(await sign(n)) };
      },
      reset: () => undefined,
    },
    prices: { nativeUsd: async () => 1_000 },
    client: () => client,
    broadcast: async (_chain: unknown, _cs: unknown, raw: Hex) => raw,
    extraContracts: () => new Map(),
    notify: (t: TradeTicket) => void tickets.push(t),
    // No block ever comes, so every transfer stays pending (a speed-up needs one).
    nextBlock: () => new Promise<void>(() => undefined),
    now: () => Date.now(),
  } as unknown as EngineDeps;
  const core = new EngineCore(deps);
  const flow = new TransferFlow(core);
  const chain = getChain(o.chainId)!;
  /** The sweep's fees at this base fee, with the chain's default preset. */
  const sweep = async () =>
    sweepFees(chain, o.baseFee, effectivePreset(await settings.getChain(o.chainId)));
  /** The flow's loop runs on after it returns: wait until no leg is still on its way. */
  const settled = async () => {
    for (let i = 0; i < 200; i++) {
      const t = tickets[tickets.length - 1];
      if (t && t.legs.every((l) => l.status !== 'queued' && l.status !== 'sending')) return t;
      await new Promise((r) => setTimeout(r, 0));
    }
    throw new Error(`flow stalled: ${JSON.stringify(tickets[tickets.length - 1]?.legs)}`);
  };
  return { flow, core, signed, estimates, oracle, sweep, settled };
}

/** What leaves the wallet: amount, gas at the price signed, and any L1 fee kept back. */
const spent = (tx: EvmTx, l1 = 0n) => tx.value + tx.gas * tx.maxFeePerGas + l1;

describe('the fees of a whole-balance transfer', () => {
  const preset = { priorityFeeGwei: '0.1', maxFeeMultiplier: 2, slippageBps: 100 };

  it('tips the whole cap where the tip is paid, so the price is known before sending', () => {
    // A quarter over the base fee plus the preset's tip, all of it as tip.
    expect(sweepFees(getChain(ETHEREUM)!, parseGwei('1'), preset)).toEqual({
      maxFeePerGas: parseGwei('1.35'),
      maxPriorityFeePerGas: parseGwei('1.35'),
    });
    // BNB Chain has no base fee: the tip alone.
    expect(sweepFees(getChain(BNB)!, 0n, preset)).toEqual({
      maxFeePerGas: parseGwei('0.1'),
      maxPriorityFeePerGas: parseGwei('0.1'),
    });
  });

  it('stays a tenth over the base fee where only the base fee is charged', () => {
    expect(sweepFees(getChain(ROBINHOOD)!, parseGwei('0.02'), preset)).toEqual({
      maxFeePerGas: parseGwei('0.022'),
      maxPriorityFeePerGas: 0n,
    });
  });
});

describe('Collect', () => {
  it('empties each wallet on Ethereum, to the wei, and skips one that cannot pay the fee', async () => {
    const balance = parseEther('0.0123456789');
    const s = setup({
      chainId: ETHEREUM,
      baseFee: parseGwei('0.8'),
      balances: { [W1]: balance, [W2]: 1_000n },
    });
    await s.flow.collect({ chainId: ETHEREUM, hubId: 'hub', walletIds: ['w1', 'w2'] });
    const t = await s.settled();

    expect(s.signed).toHaveLength(1);
    const tx = s.signed[0]!;
    expect(tx).toMatchObject({ to: HUB, data: '0x', gas: 21_000n });
    expect(tx.maxPriorityFeePerGas).toBe(tx.maxFeePerGas);
    expect(spent(tx)).toBe(balance);
    expect(t.legs.map((l) => [l.status, l.error])).toEqual([
      ['submitted', undefined],
      ['skipped', 'Nothing to collect'],
    ]);
    expect(t.legs[0]!.amountIn).toBe(tx.value.toString());
  });

  it('signs 21,000 gas on Robinhood Chain, not the 300,000 reserve', async () => {
    const balance = parseEther('0.00005');
    const s = setup({
      chainId: ROBINHOOD,
      baseFee: parseGwei('0.02'),
      balances: { [W1]: balance },
    });
    await s.flow.collect({ chainId: ROBINHOOD, hubId: 'hub', walletIds: ['w1'] });
    await s.settled();

    expect(s.signed).toHaveLength(1);
    const tx = s.signed[0]!;
    expect(tx.gas).toBe(21_000n);
    expect(tx).toMatchObject({ maxFeePerGas: parseGwei('0.022'), maxPriorityFeePerGas: 0n });
    expect(spent(tx)).toBe(balance);
    // Only the base fee is charged; the cap's tenth over it comes back: 0.000000042 ETH.
    expect(tx.gas * (tx.maxFeePerGas - parseGwei('0.02'))).toBe(parseEther('0.000000042'));
  });

  it('keeps the L1 data fee, and a quarter more, out of the amount on Base', async () => {
    const balance = parseEther('0.002');
    const l1 = 1_300_000_000n;
    const s = setup({
      chainId: BASE,
      baseFee: parseGwei('0.005'),
      balances: { [W1]: balance },
      l1Fee: l1,
    });
    await s.flow.collect({ chainId: BASE, hubId: 'hub', walletIds: ['w1'] });
    await s.settled();

    const tx = s.signed[0]!;
    expect(tx.maxPriorityFeePerGas).toBe(tx.maxFeePerGas);
    expect(spent(tx, (l1 * 125n) / 100n)).toBe(balance);
    // The oracle priced this transfer itself: same chain, gas and fees.
    const priced = s.oracle.find((c) => c.fn === 'getL1Fee')!;
    expect(parseTransaction(priced.args[0] as Hex)).toMatchObject({
      chainId: BASE,
      gas: tx.gas,
      maxFeePerGas: tx.maxFeePerGas,
      maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
    });
  });

  it('gives a wallet with code a fifth more gas than its estimate', async () => {
    const balance = parseEther('0.01');
    const s = setup({
      chainId: ETHEREUM,
      baseFee: parseGwei('1'),
      balances: { [W1]: balance },
      code: [HUB],
      estimate: 30_000n,
    });
    await s.flow.collect({ chainId: ETHEREUM, hubId: 'hub', walletIds: ['w1'] });
    await s.settled();

    const tx = s.signed[0]!;
    expect(tx.gas).toBe(36_000n);
    expect(spent(tx)).toBe(balance);
  });

  it('takes a speed-up’s higher fee out of the amount, still leaving nothing', async () => {
    const balance = parseEther('0.02');
    const s = setup({ chainId: ETHEREUM, baseFee: parseGwei('1'), balances: { [W1]: balance } });
    const started = await s.flow.collect({ chainId: ETHEREUM, hubId: 'hub', walletIds: ['w1'] });
    await s.settled();
    const first = s.signed[0]!;

    const t = await s.core.replace(started.id, 'w1', 'speedUp');
    const second = s.signed[1]!;
    expect(second.nonce).toBe(first.nonce);
    expect(second.maxFeePerGas).toBe((first.maxFeePerGas * 1125n) / 1000n + 1n);
    expect(second.maxPriorityFeePerGas).toBe(second.maxFeePerGas);
    expect(second.value).toBeLessThan(first.value);
    expect(spent(second)).toBe(balance);
    expect(t.legs[0]!.amountIn).toBe(second.value.toString());
  });
});

describe('Send', () => {
  it('sends the whole balance at Max, planned for the real recipient', async () => {
    const balance = parseEther('0.0098765');
    const s = setup({ chainId: ETHEREUM, baseFee: parseGwei('1'), balances: { [W1]: balance } });
    // The form's amount is what Max showed earlier; the send works it out again.
    const started = await s.flow.send({
      chainId: ETHEREUM,
      walletId: 'w1',
      to: OUT,
      amount: '0.009',
      all: true,
    });
    await s.settled();

    expect(s.signed).toHaveLength(1);
    const tx = s.signed[0]!;
    expect(tx.to).toBe(OUT);
    expect(tx.gas).toBe(21_000n);
    expect(spent(tx)).toBe(balance);
    expect(started.legs[0]!.amountIn).toBe(tx.value.toString());
    // Estimated once, by the plan; not simulated again with a +30% limit.
    expect(s.estimates).toEqual([{ to: OUT, value: balance / 2n }]);
  });

  it('keeps the usual fee for an amount that leaves room for it', async () => {
    const s = setup({
      chainId: ETHEREUM,
      baseFee: parseGwei('1'),
      balances: { [W1]: parseEther('0.01') },
    });
    await s.flow.send({ chainId: ETHEREUM, walletId: 'w1', to: OUT, amount: '0.005' });
    await s.settled();

    const tx = s.signed[0]!;
    expect(tx.value).toBe(parseEther('0.005'));
    // Simulated with the amount itself, signed with 30% more gas.
    expect(tx.gas).toBe(27_300n);
    expect(s.estimates[s.estimates.length - 1]).toEqual({ to: OUT, value: parseEther('0.005') });
  });

  it('sends a typed amount too close to the balance for that reserve at the exact fee', async () => {
    const balance = parseEther('0.01');
    const s = setup({ chainId: ETHEREUM, baseFee: parseGwei('1'), balances: { [W1]: balance } });
    const amount = balance - 21_000n * (await s.sweep()).maxFeePerGas;
    await s.flow.send({ chainId: ETHEREUM, walletId: 'w1', to: OUT, amount: formatEther(amount) });
    await s.settled();

    const tx = s.signed[0]!;
    expect(tx.value).toBe(amount);
    expect(tx.gas).toBe(21_000n);
    expect(spent(tx)).toBe(balance);
  });

  it('refuses an amount the balance cannot cover with its fee', async () => {
    const balance = parseEther('0.01');
    const s = setup({ chainId: ETHEREUM, baseFee: parseGwei('1'), balances: { [W1]: balance } });
    const amount = balance - 21_000n * (await s.sweep()).maxFeePerGas + 1n;
    await expect(
      s.flow.send({ chainId: ETHEREUM, walletId: 'w1', to: OUT, amount: formatEther(amount) }),
    ).rejects.toMatchObject({ code: 'insufficient_funds' });
    expect(s.signed).toHaveLength(0);
  });

  it('offers the whole balance less its exact fee as the form’s Max', async () => {
    const balance = parseEther('0.01');
    const s = setup({
      chainId: ROBINHOOD,
      baseFee: parseGwei('0.02'),
      balances: { [W1]: balance },
    });
    const fee = 21_000n * parseGwei('0.022');
    expect(await s.flow.sendPrep({ chainId: ROBINHOOD, walletId: 'w1' })).toEqual({
      feeWei: fee.toString(),
      maxAmount: (balance - fee).toString(),
    });
  });
});
