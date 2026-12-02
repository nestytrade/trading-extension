import {
  createPublicClient,
  fallback,
  http,
  type HttpTransportConfig,
  type PublicClient,
} from 'viem';
import { toViemChain } from '../../src/background/chain/client';
import type { ChainConfig } from '../../src/shared/chains';

/**
 * Elysium's public RPC refuses bursts with -32017 ("Rate Limit Exceeded"), which viem does
 * not retry. Live tests there wait and ask again, as a paced client would.
 */
const patientFetch: typeof fetch = async (input, init) => {
  for (let i = 0; ; i++) {
    const res = await fetch(input, init);
    if (i < 15 && /-32017|Rate Limit Exceeded/.test(await res.clone().text())) {
      await new Promise((r) => setTimeout(r, 700 + i * 300));
      continue;
    }
    return res;
  }
};

const paced = (url: string): HttpTransportConfig =>
  url.includes('elysium') ? { fetchFn: patientFetch, timeout: 90_000 } : {};

/**
 * One client per chain, set up as the extension's ClientPool sets them up, except that
 * Elysium's endpoint waits out the rate limit.
 */
export function pacedPool() {
  const clients = new Map<number, PublicClient>();
  return {
    get(chain: ChainConfig): PublicClient {
      let client = clients.get(chain.id);
      if (!client) {
        client = createPublicClient({
          chain: toViemChain(chain),
          transport: fallback(
            chain.rpcUrls.map((u) => http(u, { timeout: 8_000, retryCount: 1, ...paced(u) })),
          ),
          batch: { multicall: { wait: 0, batchSize: 8_192 } },
        });
        clients.set(chain.id, client);
      }
      return client;
    },
  };
}
