import { getAddress } from '../vendor/abi.mjs';
import { aggregate, decode, encode } from './multicall.mjs';
import { governor } from './treasury.mjs';
import { readMainnet } from './rpc.mjs';
import { discoverCancellations } from './nomination-cancel.mjs';

export async function nominationRights(address, fetchImpl) {
  const wallet = getAddress(address);
  if (!BigInt(wallet)) throw new Error('Missing wallet');
  return readMainnet({
    nomination: async ctx => {
      // Only a confirmed seat can check a candidate. Proposal discovery
      // separately waits until outstanding decisions have been finalized.
      const inputs = [encode('isNominationTrustee(address)', wallet)];
      const rows = await aggregate(ctx.call, inputs.map(data => [governor, false, data]));
      if (rows.some(([ok]) => !ok)) throw new Error('Could not check nomination rights');
      return decode(['bool'], rows[0][1])[0];
    },
    // Authorship persists independently of the nomination role.
    cancellations: ctx => discoverCancellations(ctx, wallet)
  }, fetchImpl);
}
