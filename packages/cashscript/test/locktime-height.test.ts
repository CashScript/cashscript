import { getLocktimeHeight, MockNetworkProvider, Network, type NetworkProvider } from '../src/index.js';

const CHIPNET_ACTIVATION_HEIGHT = 332_450;
const ACTIVATION_TIME = Date.UTC(2027, 4, 15, 12);

// A custom provider only has the standard NetworkProvider functions
const createProvider = (network: Network, blockHeight: number): NetworkProvider => {
  const provider: Pick<NetworkProvider, 'network' | 'getBlockHeight'> = { network, getBlockHeight: async () => blockHeight };
  return provider as NetworkProvider;
};

describe('getLocktimeHeight()', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    [CHIPNET_ACTIVATION_HEIGHT - 1, CHIPNET_ACTIVATION_HEIGHT - 1],
    [CHIPNET_ACTIVATION_HEIGHT, CHIPNET_ACTIVATION_HEIGHT],
    [CHIPNET_ACTIVATION_HEIGHT + 9, CHIPNET_ACTIVATION_HEIGHT],
    [CHIPNET_ACTIVATION_HEIGHT + 10, CHIPNET_ACTIVATION_HEIGHT + 1],
    [342_450, 333_450],
  ])('should use the built-in activation height for chipnet block %i', async (blockHeight, expected) => {
    expect(await getLocktimeHeight(createProvider(Network.CHIPNET, blockHeight))).toBe(expected);
  });

  it.each([Network.MAINNET, Network.TESTNET3, Network.TESTNET4, Network.REGTEST])(
    'should return the block height on %s until the activation time and throw after it',
    async (network) => {
      const provider = createProvider(network, 950_000);
      vi.useFakeTimers({ toFake: ['Date'] });

      vi.setSystemTime(ACTIVATION_TIME - 1);
      expect(await getLocktimeHeight(provider)).toBe(950_000);

      vi.setSystemTime(ACTIVATION_TIME);
      await expect(getLocktimeHeight(provider)).rejects.toThrow(
        `The activation height of one-minute blocks on ${network} is not known`,
      );
      expect(await getLocktimeHeight(provider, 940_000)).toBe(941_000);
    },
  );

  it('should follow the options of the MockNetworkProvider', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: ACTIVATION_TIME });

    const oldRules = new MockNetworkProvider();
    oldRules.setBlockHeight(2000);
    expect(await getLocktimeHeight(oldRules)).toBe(2000);

    const newRules = new MockNetworkProvider({ oneMinuteBlockActivationHeight: 1000 });
    newRules.setBlockHeight(2000);
    expect(await getLocktimeHeight(newRules)).toBe(1100);
    expect(await getLocktimeHeight(newRules, 1500)).toBe(1550);
  });
});
