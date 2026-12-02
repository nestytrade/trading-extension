import { parseAbi, parseGwei, serializeTransaction, type Address, type PublicClient } from 'viem';
import type { ChainConfig, GasPreset } from '../../shared/chains';
import type { Fees } from './fees';

/**
 * Sending a wallet's whole native balance (Collect, and Send at Max). The fee is worked out
 * so that amount + fee is the balance: nothing is left behind on chains that charge the
 * price signed, and only the unused part of a small cap on chains that refund it.
 */

/** OP Stack's fee oracle (a predeploy): prices the L1 data fee a transaction pays on top of gas. */
export const OP_FEE_ORACLE: Address = '0x420000000000000000000000000000000000000F';

const oracleAbi = parseAbi([
  'function getL1Fee(bytes) view returns (uint256)',
  'function getOperatorFee(uint256) view returns (uint256)',
]);

/**
 * Headroom over the base fee on EIP-1559 chains, the least the engine ever signs. A sweep
 * tips the whole cap, so this is also what it pays over the base fee.
 */
const SWEEP_FEE_BPS = 12_500n;
/**
 * Arbitrum-style chains charge only the base fee and give the rest of the cap back to the
 * wallet: what comes back is what a sweep leaves, so the cap stays close to the base fee.
 * Robinhood Chain's moves by a fraction of a percent between blocks.
 */
const ARB_SWEEP_FEE_BPS = 11_000n;
/** The L1 data fee follows L1 blocks and can rise before the transfer lands: keep a quarter more. */
const L1_FEE_MARGIN_BPS = 12_500n;
/**
 * A recipient with code runs it on receipt (a smart wallet, an exchange's deposit contract, an
 * EIP-7702 account): its use can differ from the estimate.
 */
const CODE_GAS_MARGIN_BPS = 12_000n;
/** A plain native transfer's gas everywhere: the least any transfer costs. */
const TRANSFER_GAS = 21_000n;

/**
 * The fees a sweep is signed with. On EIP-1559 chains the tip equals the cap, so the price
 * paid is the cap itself, known before sending. On Arbitrum-style chains a tip is ignored.
 * The preset's tip still buys the same ordering as any other transaction.
 */
export function sweepFees(chain: ChainConfig, baseFee: bigint, preset: GasPreset): Fees {
  if (chain.feeModel === 'arbitrum') {
    let max = (baseFee * ARB_SWEEP_FEE_BPS) / 10_000n;
    if (max === 0n) max = 1n;
    return { maxFeePerGas: max, maxPriorityFeePerGas: 0n };
  }
  let max = (baseFee * SWEEP_FEE_BPS) / 10_000n + parseGwei(preset.priorityFeeGwei);
  if (max === 0n) max = 1n;
  return { maxFeePerGas: max, maxPriorityFeePerGas: max };
}

/**
 * The L1 data fee of a native transfer on an OP Stack chain, with its margin, plus the
 * operator fee where the chain has one (none before the Isthmus upgrade).
 */
export async function opStackL1Fee(
  client: PublicClient,
  chainId: number,
  tx: { to: Address; value: bigint; gas: bigint; fees: Fees },
): Promise<bigint> {
  // The oracle prices the unsigned transaction and allows for the signature itself. The
  // nonce is unknown here; its one or two bytes sit well inside the margin.
  const unsigned = serializeTransaction({
    chainId,
    type: 'eip1559',
    nonce: 0,
    to: tx.to,
    value: tx.value,
    gas: tx.gas,
    maxFeePerGas: tx.fees.maxFeePerGas,
    maxPriorityFeePerGas: tx.fees.maxPriorityFeePerGas,
  });
  const [l1, operator] = await Promise.all([
    client.readContract({
      address: OP_FEE_ORACLE,
      abi: oracleAbi,
      functionName: 'getL1Fee',
      args: [unsigned],
    }),
    client
      .readContract({
        address: OP_FEE_ORACLE,
        abi: oracleAbi,
        functionName: 'getOperatorFee',
        args: [tx.gas],
      })
      .catch(() => 0n),
  ]);
  return (l1 * L1_FEE_MARGIN_BPS) / 10_000n + operator;
}

export interface Sweep {
  balance: bigint;
  /** What arrives: the balance less the fee. Zero or less when the fee takes it all. */
  value: bigint;
  /** The gas limit signed: the exact use of a plain transfer, with a margin for code. */
  gas: bigint;
  /** The node's estimate, before any margin. */
  estimate: bigint;
  fees: Fees;
  /** The L1 data fee kept back on OP Stack chains (0 elsewhere). */
  l1Fee: bigint;
}

/** What sending all of `from`'s native balance to `to` costs and delivers. */
export async function planSweep(p: {
  chain: ChainConfig;
  client: PublicClient;
  from: Address;
  to: Address;
  baseFee: bigint;
  preset: GasPreset;
}): Promise<Sweep> {
  const { chain, client } = p;
  const fees = sweepFees(chain, p.baseFee, p.preset);
  const [balance, code] = await Promise.all([
    client.getBalance({ address: p.from }),
    client.getCode({ address: p.to }).catch(() => undefined),
  ]);
  // The amount only changes the transaction's size, which matters only on L2s.
  const estimate = await client
    .estimateGas({ account: p.from, to: p.to, value: balance / 2n })
    .catch((e: unknown) => {
      // Some nodes refuse to estimate for a wallet that cannot pay any fee: nothing to send.
      if (balance < TRANSFER_GAS * fees.maxFeePerGas) return TRANSFER_GAS;
      throw e;
    });
  // A transfer to a plain address uses exactly its estimate; code can behave differently later.
  const gas = code && code !== '0x' ? (estimate * CODE_GAS_MARGIN_BPS) / 10_000n : estimate;
  let value = balance - gas * fees.maxFeePerGas;
  let l1Fee = 0n;
  if (chain.l1Fee === 'op-stack' && value > 0n) {
    l1Fee = await opStackL1Fee(client, chain.id, { to: p.to, value, gas, fees });
    value -= l1Fee;
  }
  return { balance, value, gas, estimate, fees, l1Fee };
}
