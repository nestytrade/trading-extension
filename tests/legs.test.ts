import type { Address } from 'viem';
import { describe, expect, it } from 'vitest';
import { findLeg } from '../src/background/trade/legs';
import type { VenueCtx } from '../src/background/trade/types';
import { getChain } from '../src/shared/chains';

/** A client that refuses every call, as a public RPC refuses a burst; it counts them. */
function refusing() {
  let calls = 0;
  const client = new Proxy(
    {},
    {
      get: (_target, prop) =>
        prop === 'then'
          ? undefined
          : async () => {
              calls++;
              throw new Error('HTTP request failed. Status: 429 Rate Limit Exceeded');
            },
    },
  );
  return { client, calls: () => calls };
}

describe('findLeg', () => {
  it('searches again 20 s after a search that found no pool, not ten minutes later', async () => {
    const chain = getChain(99901)!;
    const asset: Address = '0x00000000000000000000000000000000000000a1';
    const rpc = refusing();
    let now = 0;
    const ctx = { chain, client: rpc.client, now: () => now } as unknown as VenueCtx;

    expect(await findLeg(ctx, asset)).toBeNull();
    const searched = rpc.calls();
    expect(searched).toBeGreaterThan(0);

    // Within 20 s the kept answer stands: no new search.
    now = 19_999;
    expect(await findLeg(ctx, asset)).toBeNull();
    expect(rpc.calls()).toBe(searched);

    now = 20_000;
    expect(await findLeg(ctx, asset)).toBeNull();
    expect(rpc.calls()).toBeGreaterThan(searched);
  });
});
