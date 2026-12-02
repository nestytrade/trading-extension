import { decodeFunctionData, parseAbi, zeroAddress, type Address, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { MONTRA_FACTORY, MONTRA_ROUTER, montraVenue } from '../src/background/trade/launchpads';
import type { PoolRef, TxDraft, VenueCtx } from '../src/background/trade/types';
import type { PoolKey } from '../src/background/trade/uniswap/codec';
import { poolIdOf } from '../src/background/trade/uniswap/venue';
import { validateTx } from '../src/background/trade/validator';
import { getChain } from '../src/shared/chains';

const chain = getChain(99901)!;
const HOOK: Address = '0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC';
const KNTQ: Address = '0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0';
// A KNTQ-quoted launch: the coin sorts below KNTQ, so it is currency0.
const COIN: Address = '0x3eFF1F98bEc93fd13170bFd5c362294cc198c182';
const ME: Address = '0x1111111111111111111111111111111111111111';
const NOW = 1_800_000_000;

const nativeKey: PoolKey = {
  currency0: zeroAddress,
  currency1: COIN,
  fee: 0x800000,
  tickSpacing: 200,
  hooks: HOOK,
};
const kntqKey: PoolKey = {
  currency0: COIN,
  currency1: KNTQ,
  fee: 0x800000,
  tickSpacing: 60,
  hooks: HOOK,
};

/** The coin's own reads answer for `key`; the hook records `recorded`; nothing else exists. */
function ctxFor(key: PoolKey, recorded: PoolKey = key): VenueCtx {
  const reads = new Map<string, unknown>([
    ['factory', MONTRA_FACTORY],
    ['hook', HOOK],
    ['poolId', poolIdOf(key)],
  ]);
  const client = {
    multicall: async ({ contracts }: { contracts: { functionName: string }[] }) =>
      contracts.map(({ functionName }) =>
        reads.has(functionName)
          ? { status: 'success', result: reads.get(functionName) }
          : { status: 'failure', error: new Error(`no ${functionName}`) },
      ),
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === 'poolKey') return { ...recorded };
      throw new Error(`no ${functionName}`);
    },
  };
  return { chain, client, now: () => 0 } as unknown as VenueCtx;
}

describe('Montra discovery', () => {
  it('takes the pool key from the hook’s record', async () => {
    const [pool, ...more] = await montraVenue.discover(ctxFor(nativeKey), COIN);
    expect(more).toEqual([]);
    expect(pool?.label).toBe('Montra');
    expect((pool?.data as { key: PoolKey }).key).toEqual(nativeKey);
    expect(montraVenue.funding?.(ctxFor(nativeKey), pool!)).toBeUndefined();
  });

  it('ignores a record that does not hash to the coin’s pool', async () => {
    const forged = { ...kntqKey, hooks: '0x00000000000000000000000000000000000bad00' as Address };
    expect(await montraVenue.discover(ctxFor(kntqKey, forged), COIN)).toEqual([]);
  });

  it('leaves a coin without a route when nothing trades HYPE for its quote', async () => {
    expect(await montraVenue.discover(ctxFor(kntqKey), COIN)).toEqual([]);
  });
});

const swapAbi = parseAbi([
  'function swapExactIn(((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, bool zeroForOne, uint128 amountIn, uint128 minAmountOut, address recipient, uint256 deadline) s) payable returns (uint256)',
]);
const zeroForOne = (tx: TxDraft) =>
  decodeFunctionData({ abi: swapAbi, data: tx.data }).args[0].zeroForOne;

function pool(key: PoolKey, funded: boolean): PoolRef {
  const leg = { venueId: 'uniswap', id: 'leg', label: 'Uniswap', token: KNTQ, data: {} };
  return {
    venueId: 'montra',
    id: `montra:${poolIdOf(key)}`,
    label: funded ? 'Montra via KNTQ' : 'Montra',
    token: COIN,
    data: funded ? { key, quote: KNTQ, symbol: 'KNTQ', leg } : { key },
  };
}

const ctx = { chain, client: {}, now: () => NOW * 1000 } as unknown as VenueCtx;
const params = { wallet: ME, amountIn: 1000n, minOut: 5n, deadline: BigInt(NOW + 600) };

/** As the engine validates a direct Montra trade: the pool's own rule. */
function reasons(ref: PoolRef, tx: TxDraft): string[] {
  const rules = new Map(montraVenue.poolRules!(ctx, ref).map(([a, r]) => [a.toLowerCase(), r]));
  const v = validateTx(tx, {
    chain,
    from: ME,
    ownWallets: [ME],
    token: COIN,
    extraContracts: rules,
    maxValue: 10n ** 18n,
    nowS: NOW,
  });
  return v.actions.filter((a) => !a.ok).map((a) => a.reason ?? '');
}

describe('Montra trades', () => {
  it('HYPE-quoted: HYPE goes in as value on a buy, never on a sell', () => {
    const p = pool(nativeKey, false);
    const buy = montraVenue.buildBuy(ctx, p, params);
    expect([buy.to, buy.value, zeroForOne(buy)]).toEqual([MONTRA_ROUTER, 1000n, true]);
    expect(reasons(p, buy)).toEqual([]);
    expect(reasons(p, { ...buy, value: 0n })).toContain('Value does not match input');
    const sell = montraVenue.buildSell(ctx, p, params);
    expect([sell.value, zeroForOne(sell)]).toEqual([0n, false]);
    expect(reasons(p, sell)).toEqual([]);
    expect(reasons(p, { ...sell, value: 1n })).toContain('Sell must not carry native value');
  });

  it('quoted in an ERC-20 on either side of the key: no value, the right direction', () => {
    const p = pool(kntqKey, true);
    // KNTQ is currency1 here: a buy swaps one → zero.
    const buy = montraVenue.buildBuy(ctx, p, params);
    expect([buy.value, zeroForOne(buy)]).toEqual([0n, false]);
    expect(reasons(p, buy)).toEqual([]);
    expect(reasons(p, { ...buy, value: 1000n })).toContain('Value does not match input');
    const sell = montraVenue.buildSell(ctx, p, params);
    expect([sell.value, zeroForOne(sell)]).toEqual([0n, true]);
    expect(reasons(p, sell)).toEqual([]);
    const f = montraVenue.funding?.(ctx, p);
    expect([f?.asset, f?.symbol]).toEqual([KNTQ, 'KNTQ']);
  });

  it('only on the coin’s own pool', () => {
    const p = pool(kntqKey, true);
    const elsewhere = montraVenue.buildBuy(
      ctx,
      pool({ ...kntqKey, tickSpacing: 200 }, true),
      params,
    );
    expect(reasons(p, elsewhere)).toContain("Not the token's Montra pool");
    const toSomeoneElse = montraVenue.buildBuy(ctx, p, {
      ...params,
      wallet: '0xbadbadbadbadbadbadbadbadbadbadbadbadbad0',
    });
    expect(reasons(p, toSomeoneElse)).toContain('Recipient is not one of your wallets');
    const noMin = montraVenue.buildSell(ctx, p, { ...params, minOut: 0n });
    expect(reasons(p, noMin)).toContain('No minimum output (no slippage protection)');
    expect(reasons(p, { ...noMin, data: '0x12345678' as Hex })).toContain('Unknown function');
  });
});
