import { toLockHeight } from '@cashscript/utils';
import { Network } from '../interfaces.js';
import MockNetworkProvider from './MockNetworkProvider.js';
import type NetworkProvider from './NetworkProvider.js';

// The last block with 10-minute rules, for networks that have activated one-minute blocks
const ACTIVATION_HEIGHTS: Partial<Record<Network, number>> = {
  [Network.CHIPNET]: 332_450,
};

// The other networks activate on 2027-05-15 12:00 UTC (median time past). Their activation height is not known in advance.
const ACTIVATION_TIME = Date.UTC(2027, 4, 15, 12);

/**
 * Get the highest block-height locktime that the network accepts now, to use with `setLocktime()`.
 *
 * Before one-minute blocks this is the block height. After it, block-height locks still count in units of 10 minutes, so it
 * is lower than the block height. To set a deadline, add to this value: `+ 144` is about one day.
 *
 * @param provider - The network provider to get the block height from.
 * @param activationHeight - The activation height of one-minute blocks (the last block with the old rules). Only needed for
 *   networks other than chipnet. Use `Infinity` if the network has not activated yet. For a `MockNetworkProvider` it defaults to its `oneMinuteBlockActivationHeight` option.
 * @returns The current lock height.
 * @throws If the network should have activated one-minute blocks, but its activation height is not known.
 */
export async function getLocktimeHeight(provider: NetworkProvider, activationHeight?: number): Promise<number> {
  const knownActivationHeight = activationHeight ?? getActivationHeight(provider);
  return toLockHeight(await provider.getBlockHeight(), knownActivationHeight);
}

function getActivationHeight(provider: NetworkProvider): number {
  if (provider instanceof MockNetworkProvider) return provider.options.oneMinuteBlockActivationHeight ?? Infinity;

  const activationHeight = ACTIVATION_HEIGHTS[provider.network];
  if (activationHeight !== undefined) return activationHeight;

  if (provider.network !== Network.MOCKNET && Date.now() >= ACTIVATION_TIME) {
    throw new Error(
      `The activation height of one-minute blocks on ${provider.network} is not known, pass it to getLocktimeHeight() or update cashscript`,
    );
  }

  return Infinity;
}
