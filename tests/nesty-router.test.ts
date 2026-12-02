import {
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  maxUint256,
  parseAbi,
  parseEther,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';
import { describe, expect, it } from 'vitest';
import {
  ALL_VALUE,
  ROUTER_NATIVE,
  buildTransferPermit,
  nestyRouterAbi,
  nestyRouterRule,
  checkTransferPermit,
  encodeRouterExecute,
  injected,
  legSupported,
  routerBuyCalls,
  routerSellCalls,
  type FundedRoute,
  type RouterCall,
} from '../src/background/trade/nesty-router';
import { launchpadVenues } from '../src/background/trade/launchpads';
import type { PoolRef, Venue, VenueCtx } from '../src/background/trade/types';
import { PERMIT2, UNISWAP } from '../src/background/trade/uniswap/addresses';
import { decodeExecute, type PoolKey } from '../src/background/trade/uniswap/codec';
import {
  poolIdOf,
  uniswapVenue,
  type UniPool,
  type Via,
} from '../src/background/trade/uniswap/venue';
import { extraVenues, venueRules } from '../src/background/trade/venues';
import {
  validateTx,
  validateUniversalRouter,
  type ValidationContext,
} from '../src/background/trade/validator';
import { getChain } from '../src/shared/chains';
import type { ChainConfig } from '../src/shared/chains';

const ROUTER: Address = '0xce1e7a0000000000000000000000000000000001';
const ME: Address = '0x1111111111111111111111111111111111111111';
const ATTACKER: Address = '0xbadbadbadbadbadbadbadbadbadbadbadbadbad0';
const NOW = 1_800_000_000;
const SIG = `0x${'11'.repeat(65)}` as Hex;

const venue = (id: string) =>
  [...launchpadVenues, ...extraVenues, uniswapVenue].find((v) => v.id === id) as Venue;

function setup(chainId: number) {
  const chain: ChainConfig = { ...getChain(chainId)!, nestyRouter: ROUTER };
  const ctx: VenueCtx = { chain, client: {} as never, now: () => NOW * 1000 };
  return { chain, ctx };
}

// BSC: a Flap curve quoted in PEPE, funded through PancakeSwap v2.
const bsc = setup(56);
const PEPE: Address = '0x25d887Ce7a35172C62FeBFD67a1856F20FaEbB00';
const FLAP_TOKEN: Address = '0x2CC05d18F221eaD699866791B66B23937a697777';
const PORTAL: Address = '0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0';
const pepeLeg: PoolRef = {
  venueId: 'pancake-v2-bsc',
  id: 'pepe-wbnb',
  label: 'PancakeSwap v2',
  token: PEPE,
  data: { pair: '0x0000000000000000000000000000000000000abc', stable: false },
};
const flapPool: PoolRef = {
  venueId: 'flap',
  id: `flap:${FLAP_TOKEN.toLowerCase()}`,
  label: 'Flap curve via PEPE',
  token: FLAP_TOKEN,
  data: { portal: PORTAL, quote: PEPE, symbol: 'PEPE', leg: pepeLeg },
};

// Robinhood: a Pons curve quoted in USDG, funded through Uniswap v3 (Universal Router).
const rh = setup(4663);
const USDG: Address = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
const NOODS: Address = '0x227642e8A9dFb94873EeE4e316af9cE06659FCEd';
const CURVE: Address = '0xA61E57E11e7a1765925aA1532073caAc52567c87';
const usdgLeg: PoolRef<UniPool> = {
  venueId: 'uniswap',
  id: 'usdg-weth',
  label: 'Uniswap v3',
  token: USDG,
  data: {
    kind: 'v3',
    pool: '0x52e65B17fB6E5BA00Ed806f37Afcd2DaA50271Ca',
    quote: rh.chain.wrappedNative,
    fee: 100,
  },
};
const ponsPool: PoolRef = {
  venueId: 'pons',
  id: `pons:${CURVE.toLowerCase()}`,
  label: 'Pons curve via USDG',
  token: NOODS,
  data: { curve: CURVE, quote: USDG, symbol: 'USDG', leg: usdgLeg },
};

function route(ctx: VenueCtx, pool: PoolRef, leg: PoolRef, asset: Address): FundedRoute {
  return {
    ctx,
    router: ROUTER,
    wallet: ME,
    venue: venue(pool.venueId),
    pool,
    legVenue: venue(leg.venueId),
    leg,
    asset,
    deadline: BigInt(NOW + 600),
  };
}

function vctx(
  s: { chain: ChainConfig; ctx: VenueCtx },
  r: FundedRoute,
  extra: Partial<ValidationContext> = {},
): ValidationContext {
  const rules = new Map(venueRules(s.chain.id));
  for (const [a, rule] of r.venue.poolRules?.(s.ctx, r.pool) ?? [])
    rules.set(a.toLowerCase(), rule);
  rules.set(ROUTER.toLowerCase(), nestyRouterRule(ROUTER));
  return {
    chain: s.chain,
    from: ME,
    ownWallets: [ME],
    token: r.pool.token,
    fundingAsset: r.asset,
    router: UNISWAP[s.chain.id]?.universalRouter,
    extraContracts: rules,
    maxValue: parseEther('1'),
    nowS: NOW,
    ...extra,
  };
}

const permit = {
  permitted: { token: FLAP_TOKEN, amount: 1000n },
  nonce: 7n,
  deadline: BigInt(NOW + 600),
};

function buyTx(r: FundedRoute, sweep: Address[], calls?: RouterCall[]) {
  const c =
    calls ?? routerBuyCalls({ ...r, amountIn: parseEther('0.01'), assetMin: 1n, minOut: 5n });
  return {
    to: ROUTER,
    data: encodeRouterExecute({
      calls: c,
      tokenOut: r.pool.token,
      minOut: 5n,
      sweep,
      deadline: r.deadline,
    }),
    value: parseEther('0.01'),
  };
}

function sellTx(r: FundedRoute, sweep: Address[], calls?: RouterCall[], p = permit) {
  const c = calls ?? routerSellCalls({ ...r, assetMin: 1n, minOut: 5n })!;
  return {
    to: ROUTER,
    data: encodeRouterExecute({
      calls: c,
      permit: { permit: p, signature: SIG },
      tokenOut: ROUTER_NATIVE,
      minOut: 5n,
      sweep,
      deadline: r.deadline,
    }),
    value: 0n,
  };
}

const reasons = (v: ReturnType<typeof validateTx>) =>
  v.actions.filter((a) => !a.ok).map((a) => a.reason);

describe('balance injection', () => {
  const approveAbi = parseAbi(['function approve(address,uint256)']);
  it('finds the amount word wherever the encoder put it', () => {
    const c = injected(PEPE, (a) => ({
      to: PEPE,
      data: encodeFunctionData({ abi: approveAbi, functionName: 'approve', args: [PORTAL, a] }),
      value: 0n,
    }));
    expect(c.injectOffset).toBe(36n);
    expect(c.data.endsWith('0'.repeat(64))).toBe(true);
  });

  it('matches the offsets proven in the fork tests', () => {
    const buy = routerBuyCalls({
      ...route(bsc.ctx, flapPool, pepeLeg, PEPE),
      amountIn: 1n,
      assetMin: 1n,
      minOut: 1n,
    });
    // Flap swapExactInput: selector, tuple offset, inputToken, outputToken, inputAmount.
    expect(buy[1]?.injectOffset).toBe(100n);
    expect(buy[1]?.spender).toBe(PORTAL);
    const sell = routerSellCalls({
      ...route(rh.ctx, ponsPool, usdgLeg, USDG),
      assetMin: 1n,
      minOut: 1n,
    })!;
    expect(sell[0]?.injectOffset).toBe(4n); // Pons sell(tokensIn, ...)
    expect(sell[1]?.injectOffset).toBe(36n); // USDG transfer to the Universal Router
  });

  it('refuses a call where the amount cannot be placed exactly once', () => {
    expect(() =>
      injected(PEPE, (a) => ({
        to: PEPE,
        data: encodeFunctionData({
          abi: parseAbi(['function f(uint256,uint256)']),
          functionName: 'f',
          args: [a, a],
        }),
        value: 0n,
      })),
    ).toThrow();
    expect(() => injected(PEPE, (a) => ({ to: PEPE, data: '0x', value: a }))).toThrow();
  });
});

describe('router plans', () => {
  it('builds a Flap buy and sell through PancakeSwap v2', () => {
    const r = route(bsc.ctx, flapPool, pepeLeg, PEPE);
    const buy = routerBuyCalls({ ...r, amountIn: 5n, assetMin: 1n, minOut: 1n });
    const pancake = '0x10ED43C718714eb63d5aA57B78B54704E256024E';
    // No approve steps: the router lets each step's spender pull for that call only.
    expect(buy.map((c) => [c.target, c.spender])).toEqual([
      [pancake, zeroAddress],
      [PORTAL, PORTAL],
    ]);
    expect(buy[0]?.value).toBe(5n);
    const sell = routerSellCalls({ ...r, assetMin: 1n, minOut: 1n })!;
    expect(sell.map((c) => [c.target, c.spender])).toEqual([
      [PORTAL, PORTAL],
      [pancake, pancake],
    ]);
  });

  it('sells into a Uniswap leg by handing the asset to the Universal Router', () => {
    const r = route(rh.ctx, ponsPool, usdgLeg, USDG);
    expect(legSupported(rh.ctx, uniswapVenue, usdgLeg)).toBe(true);
    const sell = routerSellCalls({ ...r, assetMin: 1n, minOut: 1n })!;
    expect(sell.map((c) => c.target)).toEqual([CURVE, USDG, UNISWAP[4663]!.universalRouter]);
  });

  it('sells into a v4 leg too, paying the pool from the Universal Router’s balance', () => {
    const v4: PoolRef<UniPool> = {
      ...usdgLeg,
      data: {
        kind: 'v4',
        poolId: '0x01',
        key: {
          currency0: zeroAddress,
          currency1: USDG,
          fee: 500,
          tickSpacing: 10,
          hooks: zeroAddress,
        },
        quote: zeroAddress,
      },
    };
    expect(legSupported(rh.ctx, uniswapVenue, v4)).toBe(true);
  });
});

// Elysium: Montra coins quoted in an ERC-20, funded through Uniswap legs.
const ely = setup(99901);
const UR_ELY = UNISWAP[99901]!.universalRouter;
const MONTRA_ROUTER: Address = '0xc6E9a8E1a99023B67067B8A3605403b8d7B3A157';
const MONTRA_HOOK: Address = '0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC';
const KNTQ: Address = '0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0';
const MONTRA: Address = '0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327';
const WQQQX: Address = '0x9039Ebd84eE2a0e198EB265E692390762995872C';
const USDC_ELY: Address = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65';
// Launched coins: the first sorts below its quote, the other two above theirs.
const KNTQ_COIN: Address = '0x3eFF1F98bEc93fd13170bFd5c362294cc198c182';
const MONTRA_COIN: Address = '0x43348DA1bC4a30Ba55d5bFe884d77E523bA89bb9';
const QQQ_COIN: Address = '0xFf397a10f2d2F326478D9CeecD35cCa1F6f58dfc';

function v4Key(
  a: Address,
  b: Address,
  fee: number,
  spacing: number,
  hooks: Address = zeroAddress,
): PoolKey {
  const [currency0, currency1] = BigInt(a) < BigInt(b) ? [a, b] : [b, a];
  return { currency0, currency1, fee, tickSpacing: spacing, hooks };
}

function uniLeg(asset: Address, data: UniPool): PoolRef<UniPool> {
  return { venueId: 'uniswap', id: `${asset}-leg`, label: 'Uniswap', token: asset, data };
}

const v4Leg = (asset: Address, key: PoolKey, quote: Address, via?: Via) =>
  uniLeg(asset, { kind: 'v4', poolId: poolIdOf(key), key, quote, ...(via ? { via } : {}) });

const kntqLeg = v4Leg(KNTQ, v4Key(zeroAddress, KNTQ, 3000, 60), zeroAddress);
// A hooked pool, as MONTRA's deepest are.
const montraHookedLeg = v4Leg(
  MONTRA,
  v4Key(zeroAddress, MONTRA, 10_000, 200, '0x506f3d0000000000000000000000000000000044'),
  zeroAddress,
);
const usdcBridge: Via = {
  stable: USDC_ELY,
  pool: '0x00000000000000000000000000000000000000b1',
  fee: 500,
};
const qqqLeg = v4Leg(
  WQQQX,
  v4Key(USDC_ELY, WQQQX, 0x800000, 60, '0x409c4c0000000000000000000000000000000044'),
  USDC_ELY,
  usdcBridge,
);

function montraPool(coin: Address, quote: Address, symbol: string, leg: PoolRef): PoolRef {
  const key = v4Key(coin, quote, 0x800000, 60, MONTRA_HOOK);
  return {
    venueId: 'montra',
    id: `montra:${poolIdOf(key)}`,
    label: `Montra via ${symbol}`,
    token: coin,
    data: { key, quote, symbol, leg },
  };
}

const prefunded = (s: { ctx: VenueCtx }, leg: PoolRef) =>
  uniswapVenue.buildSellPrefunded!(s.ctx, leg, {
    wallet: ME,
    minOut: 5n,
    deadline: BigInt(NOW + 600),
  })!;

/** The Universal Router step of a router sell, checked as the router rule checks it. */
function urStep(s: { chain: ChainConfig }, asset: Address, tx: { to: Address; data: Hex }) {
  return validateUniversalRouter(
    { ...tx, value: 0n },
    {
      chain: s.chain,
      from: ROUTER,
      ownWallets: [ME, ROUTER],
      token: asset,
      router: UNISWAP[s.chain.id]?.universalRouter,
      maxValue: 0n,
      nowS: NOW,
    },
  ).filter((a) => !a.ok);
}

describe('Universal Router sells of its own balance (Nesty Router sells)', () => {
  it('v4 paired with native: settle from the router, swap all of it, take native to you', () => {
    const tx = prefunded(ely, kntqLeg);
    const [v4] = decodeExecute(tx.data).commands;
    expect(decodeExecute(tx.data).commands).toHaveLength(1);
    expect(v4).toMatchObject({
      type: 'V4_SWAP',
      actions: [
        { type: 'SETTLE', currency: KNTQ, amount: 1n << 255n, payerIsUser: false },
        { type: 'SWAP_EXACT_IN_SINGLE', zeroForOne: false, amountIn: 0n, amountOutMinimum: 5n },
        { type: 'TAKE', currency: zeroAddress, recipient: ME, amount: 0n },
      ],
    });
    expect(urStep(ely, KNTQ, tx)).toEqual([]);
  });

  it('v4 paired with wrapped native: unwrapped to you', () => {
    const weth = rh.chain.wrappedNative;
    const tx = prefunded(rh, v4Leg(USDG, v4Key(weth, USDG, 500, 10), weth));
    const cmds = decodeExecute(tx.data).commands;
    expect(cmds.map((c) => c.type)).toEqual(['V4_SWAP', 'UNWRAP_WETH']);
    expect(cmds[1]).toMatchObject({ recipient: ME, amountMin: 5n });
    expect(urStep(rh, USDG, tx)).toEqual([]);
  });

  it('v4 paired with USDC: the USDC goes on through the v3 bridge, none left behind', () => {
    const tx = prefunded(ely, qqqLeg);
    const cmds = decodeExecute(tx.data).commands;
    expect(cmds.map((c) => c.type)).toEqual(['V4_SWAP', 'V3_SWAP_EXACT_IN', 'UNWRAP_WETH']);
    expect(cmds[0]).toMatchObject({
      actions: [
        { type: 'SETTLE', currency: WQQQX },
        { type: 'SWAP_EXACT_IN_SINGLE', amountIn: 0n, amountOutMinimum: 1n },
        {
          type: 'TAKE',
          currency: USDC_ELY,
          recipient: '0x0000000000000000000000000000000000000002',
        },
      ],
    });
    expect(cmds[1]).toMatchObject({ amountIn: 1n << 255n, amountOutMin: 5n, payerIsUser: false });
    expect(urStep(ely, WQQQX, tx)).toEqual([]);
  });

  it('v4 through a v4 hop (flETH on Base): one unlock, native to you', () => {
    const base = setup(8453);
    const flETH: Address = '0x000000000D564D5be76f7f0d28fE52605afC7Cf8';
    const asset = getAddress('0x00000000000000000000000000000000000a55e7');
    const hop: Via = {
      stable: flETH,
      pool: zeroAddress,
      fee: 0,
      v4Key: v4Key(zeroAddress, flETH, 0, 60, '0x9e433f32bb5481a9ca7dff5b3af74a7ed041a888'),
    };
    const tx = prefunded(base, v4Leg(asset, v4Key(flETH, asset, 0x800000, 60), flETH, hop));
    const [v4] = decodeExecute(tx.data).commands;
    expect(v4).toMatchObject({
      actions: [
        { type: 'SETTLE', currency: asset },
        { type: 'SWAP_EXACT_IN_SINGLE', amountOutMinimum: 1n },
        { type: 'SWAP_EXACT_IN_SINGLE', zeroForOne: false, amountOutMinimum: 5n },
        { type: 'TAKE', currency: zeroAddress, recipient: ME },
      ],
    });
    expect(urStep(base, asset, tx)).toEqual([]);
  });

  it('v2 paired with USDC: the router’s USDC balance goes on through the bridge', () => {
    const tx = prefunded(
      ely,
      uniLeg(WQQQX, {
        kind: 'v2',
        pair: '0x00000000000000000000000000000000000000a2',
        quote: USDC_ELY,
        token0: WQQQX,
        via: usdcBridge,
      }),
    );
    const cmds = decodeExecute(tx.data).commands;
    expect(cmds.map((c) => c.type)).toEqual([
      'V2_SWAP_EXACT_IN',
      'V3_SWAP_EXACT_IN',
      'UNWRAP_WETH',
    ]);
    expect(cmds[0]).toMatchObject({ amountIn: 1n << 255n, amountOutMin: 1n, payerIsUser: false });
    expect(urStep(ely, WQQQX, tx)).toEqual([]);
  });
});

describe('Elysium: Montra coins quoted in an ERC-20, through the router', () => {
  const cases = [
    { quote: 'KNTQ (v4 leg)', pool: montraPool(KNTQ_COIN, KNTQ, 'KNTQ', kntqLeg), asset: KNTQ },
    {
      quote: 'MONTRA (hooked v4 leg)',
      pool: montraPool(MONTRA_COIN, MONTRA, 'MONTRA', montraHookedLeg),
      asset: MONTRA,
    },
    {
      quote: 'wQQQx (v4 leg through USDC)',
      pool: montraPool(QQQ_COIN, WQQQX, 'wQQQx', qqqLeg),
      asset: WQQQX,
    },
  ];
  for (const c of cases) {
    it(`passes a buy and a sell of a coin quoted in ${c.quote}`, () => {
      const leg = (c.pool.data as { leg: PoolRef }).leg;
      const r = route(ely.ctx, c.pool, leg, c.asset);
      expect(legSupported(ely.ctx, uniswapVenue, leg)).toBe(true);
      const buy = buyTx(r, [c.asset, ely.chain.wrappedNative]);
      expect(reasons(validateTx(buy, vctx(ely, r)))).toEqual([]);
      const p = { ...permit, permitted: { token: c.pool.token, amount: 1000n } };
      const sell = sellTx(r, [c.pool.token, c.asset, ely.chain.wrappedNative], undefined, p);
      expect(reasons(validateTx(sell, vctx(ely, r, { maxPermit: 1000n, maxValue: 0n })))).toEqual(
        [],
      );
    });
  }

  it('plans the trades: Uniswap leg, then Montra with the amount injected (uint128)', () => {
    const r = route(ely.ctx, cases[0]!.pool, kntqLeg, KNTQ);
    const buy = routerBuyCalls({ ...r, amountIn: 7n, assetMin: 1n, minOut: 1n });
    expect(buy.map((c) => [c.target, c.spender, c.value])).toEqual([
      [UR_ELY, zeroAddress, 7n],
      [MONTRA_ROUTER, MONTRA_ROUTER, 0n],
    ]);
    // swapExactIn(key (5 words), zeroForOne, amountIn, ...): amountIn is word 7.
    expect(buy[1]?.injectOffset).toBe(4n + 6n * 32n);
    const sell = routerSellCalls({ ...r, assetMin: 1n, minOut: 1n })!;
    expect(sell.map((c) => [c.target, c.spender])).toEqual([
      [MONTRA_ROUTER, MONTRA_ROUTER],
      [KNTQ, zeroAddress],
      [UR_ELY, zeroAddress],
    ]);
    expect(sell[0]?.injectOffset).toBe(4n + 6n * 32n);
  });

  it('blocks a Montra step on another pool, or paid to someone else', () => {
    const pool = cases[0]!.pool;
    const r = route(ely.ctx, pool, kntqLeg, KNTQ);
    const other = {
      ...pool,
      data: { ...(pool.data as object), key: v4Key(KNTQ_COIN, KNTQ, 0x800000, 200, MONTRA_HOOK) },
    };
    const [fund] = routerBuyCalls({ ...r, amountIn: 1n, assetMin: 1n, minOut: 5n });
    const [, elsewhere] = routerBuyCalls({
      ...r,
      pool: other,
      amountIn: 1n,
      assetMin: 1n,
      minOut: 5n,
    });
    expect(
      reasons(
        validateTx(buyTx(r, [KNTQ, ely.chain.wrappedNative], [fund!, elsewhere!]), vctx(ely, r)),
      ),
    ).toContain("Not the token's Montra pool");
    const [, theft] = routerBuyCalls({
      ...r,
      wallet: ATTACKER,
      amountIn: 1n,
      assetMin: 1n,
      minOut: 5n,
    });
    expect(
      reasons(validateTx(buyTx(r, [KNTQ, ely.chain.wrappedNative], [fund!, theft!]), vctx(ely, r))),
    ).toContain('Recipient is not one of your wallets');
  });
});

describe('validator: Nesty Router', () => {
  const fr = route(bsc.ctx, flapPool, pepeLeg, PEPE);
  const pr = route(rh.ctx, ponsPool, usdgLeg, USDG);
  const flapSweep = [PEPE, bsc.chain.wrappedNative];
  const sellSweep = [FLAP_TOKEN, PEPE, bsc.chain.wrappedNative];

  it('passes a Flap buy and sell (PancakeSwap v2 leg)', () => {
    const v = validateTx(buyTx(fr, flapSweep), vctx(bsc, fr));
    expect(reasons(v)).toEqual([]);
    const s = validateTx(sellTx(fr, sellSweep), vctx(bsc, fr, { maxPermit: 1000n, maxValue: 0n }));
    expect(reasons(s)).toEqual([]);
  });

  it('passes a Pons buy and sell (Uniswap v3 leg)', () => {
    const v = validateTx(buyTx(pr, [USDG, rh.chain.wrappedNative]), vctx(rh, pr));
    expect(reasons(v)).toEqual([]);
    const p = { ...permit, permitted: { token: NOODS, amount: 1000n } };
    const s = validateTx(
      sellTx(pr, [NOODS, USDG, rh.chain.wrappedNative], undefined, p),
      vctx(rh, pr, { maxPermit: 1000n, maxValue: 0n }),
    );
    expect(reasons(s)).toEqual([]);
  });

  it('is off without a funded route', () => {
    const v = validateTx(buyTx(fr, flapSweep), vctx(bsc, fr, { fundingAsset: undefined }));
    expect(v.ok).toBe(false);
  });

  it('blocks spending someone else’s allowance (transferFrom)', () => {
    const calls = routerBuyCalls({ ...fr, amountIn: 1n, assetMin: 1n, minOut: 5n });
    calls.push({
      target: FLAP_TOKEN,
      value: 0n,
      data: encodeFunctionData({
        abi: parseAbi(['function transferFrom(address,address,uint256)']),
        functionName: 'transferFrom',
        args: [ATTACKER, ME, 1n],
      }),
      injectToken: zeroAddress,
      injectOffset: 0n,
      spender: zeroAddress,
    });
    expect(reasons(validateTx(buyTx(fr, flapSweep, calls), vctx(bsc, fr)))).toContain(
      'Unknown function',
    );
  });

  it('blocks calls to Permit2 and to the router itself', () => {
    for (const target of [PERMIT2, ROUTER]) {
      const calls = [
        {
          target,
          value: 0n,
          data: '0x00' as Hex,
          injectToken: zeroAddress,
          injectOffset: 0n,
          spender: zeroAddress,
        },
      ];
      expect(reasons(validateTx(buyTx(fr, flapSweep, calls), vctx(bsc, fr)))).toContain(
        'Permit2 and the router itself are off limits',
      );
    }
  });

  it('blocks approve steps, unknown spenders and hand-overs to anyone but the next step', () => {
    const [fund, curveBuy] = routerBuyCalls({ ...fr, amountIn: 1n, assetMin: 1n, minOut: 5n });
    const erc20 = parseAbi([
      'function approve(address,uint256)',
      'function transfer(address,uint256)',
    ]);
    const step = (fn: 'approve' | 'transfer', to: Address) =>
      injected(PEPE, (a) => ({
        to: PEPE,
        data: encodeFunctionData({ abi: erc20, functionName: fn, args: [to, a] }),
        value: 0n,
      }));
    const check = (calls: RouterCall[]) =>
      reasons(validateTx(buyTx(fr, flapSweep, calls), vctx(bsc, fr)));
    // Even to a known venue: an approval made by a step would outlive it.
    expect(check([fund!, step('approve', PORTAL), curveBuy!])).toContain(
      'Approvals are made by the router itself',
    );
    expect(check([fund!, { ...curveBuy!, spender: ATTACKER }])).toContain(
      'Spender is not an allowlisted venue',
    );
    expect(check([fund!, step('transfer', ATTACKER), curveBuy!])).toContain(
      'Recipient is not the next step',
    );
  });

  it('blocks approvals and hand-overs that are not the router’s exact balance', () => {
    const calls = routerBuyCalls({ ...fr, amountIn: 1n, assetMin: 1n, minOut: 5n });
    for (const injectToken of [zeroAddress, ROUTER_NATIVE]) {
      const bad = [
        calls[0]!,
        { ...calls[1]!, injectToken, injectOffset: injectToken === zeroAddress ? 0n : 100n },
      ];
      expect(reasons(validateTx(buyTx(fr, flapSweep, bad), vctx(bsc, fr)))).toContain(
        'Approval without an injected token amount',
      );
    }
    const sell = routerSellCalls({ ...pr, assetMin: 1n, minOut: 5n })!;
    sell[1] = { ...sell[1]!, injectToken: zeroAddress, injectOffset: 0n };
    const p = { ...permit, permitted: { token: NOODS, amount: 1000n } };
    expect(
      reasons(
        validateTx(
          sellTx(pr, [NOODS, USDG, rh.chain.wrappedNative], sell, p),
          vctx(rh, pr, { maxPermit: 1000n, maxValue: 0n }),
        ),
      ),
    ).toContain("Amount is not the router's balance");
  });

  it('blocks a curve buy paid to someone else', () => {
    const calls = routerBuyCalls({
      ...pr,
      wallet: ATTACKER,
      amountIn: 1n,
      assetMin: 1n,
      minOut: 5n,
    });
    expect(
      reasons(validateTx(buyTx(pr, [USDG, rh.chain.wrappedNative], calls), vctx(rh, pr))),
    ).toContain('Recipient is not one of your wallets');
  });

  it('blocks unknown contracts and out-of-range amount slots', () => {
    const calls = routerBuyCalls({ ...fr, amountIn: 1n, assetMin: 1n, minOut: 5n });
    const odd = [{ ...(calls[1] as RouterCall), target: ATTACKER }];
    expect(reasons(validateTx(buyTx(fr, flapSweep, odd), vctx(bsc, fr)))).toContain(
      'Contract is not on the allowlist',
    );
    const slot = [{ ...(calls[1] as RouterCall), injectOffset: 10_000n }];
    expect(reasons(validateTx(buyTx(fr, flapSweep, slot), vctx(bsc, fr)))).toContain(
      'Outside the call data',
    );
  });

  it('requires every touched asset to be returned', () => {
    expect(reasons(validateTx(buyTx(fr, [bsc.chain.wrappedNative]), vctx(bsc, fr)))).toContain(
      'Left in the router instead of returned to you',
    );
  });

  it('checks what comes out and the Permit2 pull', () => {
    const tx = buyTx(fr, flapSweep);
    const call = decodeFunctionData({ abi: nestyRouterAbi, data: tx.data });
    const args = [...call.args] as unknown[];
    args[2] = PEPE; // pays out the quote asset instead of the token
    const bad = {
      ...tx,
      data: encodeFunctionData({
        abi: nestyRouterAbi,
        functionName: 'execute',
        args: args as never,
      }),
    };
    expect(reasons(validateTx(bad, vctx(bsc, fr)))).toContain(
      'A buy must pay out the selected token',
    );

    const other = { ...permit, permitted: { token: PEPE, amount: 1000n } };
    expect(
      reasons(
        validateTx(
          sellTx(fr, sellSweep, undefined, other),
          vctx(bsc, fr, { maxPermit: 1000n, maxValue: 0n }),
        ),
      ),
    ).toContain('Permit is for a different token');
    expect(
      reasons(validateTx(sellTx(fr, sellSweep), vctx(bsc, fr, { maxPermit: 999n, maxValue: 0n }))),
    ).toContain('Permit amount is above the amount being sold');
  });

  it('caps the ether steps may spend', () => {
    const calls = routerBuyCalls({ ...fr, amountIn: parseEther('0.02'), assetMin: 1n, minOut: 5n });
    expect(reasons(validateTx(buyTx(fr, flapSweep, calls), vctx(bsc, fr)))).toContain(
      'Steps spend more than the transaction value',
    );
    const all = [{ ...(calls[0] as RouterCall), value: ALL_VALUE }, ...calls.slice(1)];
    expect(reasons(validateTx(buyTx(fr, flapSweep, all), vctx(bsc, fr)))).not.toContain(
      'Steps spend more than the transaction value',
    );
  });
});

describe('transfer permits', () => {
  it('uses a fresh random nonce and a short deadline', () => {
    const a = buildTransferPermit(FLAP_TOKEN, 5n, NOW);
    const b = buildTransferPermit(FLAP_TOKEN, 5n, NOW);
    expect(a.nonce).not.toBe(b.nonce);
    expect(a.nonce < 2n ** 248n).toBe(true);
    expect(a.deadline).toBe(BigInt(NOW + 600));
  });

  it('is checked against the configured router', () => {
    const c = vctx(bsc, route(bsc.ctx, flapPool, pepeLeg, PEPE), { maxPermit: 1000n });
    expect(checkTransferPermit(permit, ROUTER, c).ok).toBe(true);
    expect(checkTransferPermit(permit, ATTACKER, c).reason).toBe('Spender is not the Nesty Router');
    const late = { ...permit, deadline: maxUint256 };
    expect(checkTransferPermit(late, ROUTER, c).ok).toBe(false);
  });
});
