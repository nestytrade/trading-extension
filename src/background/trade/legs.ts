import { parseUnits, type Address } from 'viem';
import { legSupported } from './nesty-router';
import type { PoolRef, Side, Venue, VenueCtx } from './types';
import { uniswapVenue } from './uniswap/venue';
import { extraVenues } from './venues';

/**
 * Native ↔ asset pools for curves quoted in an ERC-20 (PEPE, USDG, USDT...): the AMM pool
 * that gives the most of the asset for a typical buy. Found once per asset and cached;
 * prices still come from fresh quotes on that pool.
 */

const AMMS: Venue[] = [uniswapVenue, ...extraVenues];
const LEG_TTL_MS = 10 * 60_000;
/**
 * How long a search that found no pool is kept. A pool read or quote the RPC refused looks
 * the same as no pool here, so a later quote searches again: one refused burst must not
 * leave every coin quoted in that asset without a route for ten minutes.
 *
 * Private RPC: Elysium's public RPC refuses calls past about fifteen a second per IP (429,
 * "Rate Limit Exceeded"). A refused search kept KNTQ-quoted Montra coins on "No route" for
 * ten minutes (seen 2026-12-02).
 */
const NO_LEG_TTL_MS = 20_000;
const cache = new Map<string, { at: number; leg: PoolRef | null }>();

function ammVenue(id: string): Venue | undefined {
  return AMMS.find((v) => v.id === id);
}

export async function findLeg(ctx: VenueCtx, asset: Address): Promise<PoolRef | null> {
  const key = `${ctx.chain.id}:${asset.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit && ctx.now() - hit.at < (hit.leg ? LEG_TTL_MS : NO_LEG_TTL_MS)) return hit.leg;
  const probe = parseUnits(ctx.chain.quickBuyAmounts[1] ?? '0.01', 18);
  const found = await Promise.all(
    AMMS.filter((v) => v.supports(ctx.chain.id)).map(async (v) => {
      // Only pools the Nesty Router can also sell into (every Uniswap pool kind, and
      // allowance-based routers), so a leg found here serves either way of trading.
      const pools = (await v.discover(ctx, asset).catch(() => [])).filter((p) =>
        legSupported(ctx, v, p),
      );
      const outs = await Promise.all(
        pools.map((p) =>
          v.quote(ctx, p, 'buy', [probe]).then(
            (r) => r[0] ?? null,
            () => null,
          ),
        ),
      );
      return pools.map((pool, i) => ({ pool, out: outs[i] ?? null }));
    }),
  );
  let best: { pool: PoolRef; out: bigint } | null = null;
  for (const c of found.flat()) {
    if (c.out && (!best || c.out > best.out)) best = { pool: c.pool, out: c.out };
  }
  const leg = best?.pool ?? null;
  cache.set(key, { at: ctx.now(), leg });
  return leg;
}

/** Native → asset (buy) or asset → native (sell) quotes on a leg found by findLeg. */
export function quoteLeg(
  ctx: VenueCtx,
  leg: PoolRef,
  side: Side,
  amounts: readonly bigint[],
): Promise<(bigint | null)[]> {
  const venue = ammVenue(leg.venueId);
  if (!venue) return Promise.resolve(amounts.map(() => null));
  return venue.quote(ctx, leg, side, amounts);
}
