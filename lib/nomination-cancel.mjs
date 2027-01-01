import { getAddress } from '../vendor/abi.mjs';
import { aggregate, decode, encode } from './multicall.mjs';
import { readMainnet, Revert } from './rpc.mjs';
import { governor } from './treasury.mjs';

const proposal = ['address','uint64','uint64','address','uint96','bytes32','bytes32','uint256','uint256','uint256','uint8'];
const uint = raw => decode(['uint256'], raw)[0];
const read = (signature, ...args) => [governor, false, encode(signature, ...args)];

function check(ok) {
  if (!ok) throw new Error('Nomination could not be verified');
}

async function views(ctx, requests) {
  const rows = await aggregate(ctx.call, requests);
  check(rows.every(([ok]) => ok));
  return rows.map(([, raw]) => raw);
}

export async function discoverCancellations(ctx, wallet) {
  // Only the two administrative slots can contain a live nomination.
  // Their IDs may be separated by automatic funding ballots.
  const [first, last, count] = (await views(ctx, [
    read('firstInRound()'), read('lastInRound()'), read('proposalCount()')
  ])).map(uint);
  check(!!first === !!last && first <= last && last <= count && last <= Number.MAX_SAFE_INTEGER);
  if (!first) return [];
  const ids = first === last ? [first] : [first, last];
  const rows = await views(ctx, ids.flatMap(id => [
    read('actionOf(uint256)', id), read('state(uint256)', id), read('proposals(uint256)', id)
  ]));
  const result = [];
  ids.forEach((id, i) => {
    const action = uint(rows[i * 3]), state = uint(rows[i * 3 + 1]);
    check(action <= 6n && state <= 8n);
    if (action !== 0n || state !== 0n) return;
    const [proposer, height, closesAt, recipient, , , , , , , recorded] = decode(proposal, rows[i * 3 + 2]);
    check(height > 0n && height <= ctx.block && BigInt(proposer) && BigInt(recipient) && closesAt <= Number.MAX_SAFE_INTEGER);
    // cancel() depends on authorship, even after a trustee handover.
    if (proposer === wallet && !recorded && closesAt > ctx.timestamp) {
      result.push({ id: Number(id), recipient, closesAt: Number(closesAt) });
    }
  });
  return result;
}

export async function cancelableNominations(address, fetchImpl) {
  const wallet = getAddress(address);
  if (!BigInt(wallet)) return [];
  const { items } = await readMainnet({ items: ctx => discoverCancellations(ctx, wallet) }, fetchImpl);
  return items;
}

export async function simulateCancellation(address, id, fetchImpl) {
  const wallet = getAddress(address);
  if (!BigInt(wallet) || !Number.isSafeInteger(id) || id <= 0) return;
  const { result } = await readMainnet({ result: async ctx => {
    const nomination = (await discoverCancellations(ctx, wallet)).find(item => item.id === id);
    if (!nomination) return;
    const data = encode('cancel(uint256)', id);
    try {
      check(await ctx.call(governor, data, wallet) === '0x');
      return { ...nomination, data };
    } catch (error) {
      if (!(error instanceof Revert)) throw error;
    }
  } }, fetchImpl);
  return result;
}
