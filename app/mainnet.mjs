import { getAddress, id } from '../vendor/abi.mjs';
import { directMaintenance, matchesBatch } from '../lib/batch.mjs';
import { chosen } from '../lib/selection.mjs';
import { aggregateCall, decode, encode, multicall } from '../lib/multicall.mjs';
import { governor, snapshotType } from '../lib/treasury.mjs';
import { vault } from '../lib/vault.mjs';
import { governor as legacy, distributor, delegatee } from '../lib/legacy.mjs';
import { trusteeMethods } from '../lib/trustee-rules.mjs';
import { readMainnet } from '../lib/rpc.mjs';
import { assertSupportedPool } from '../lib/pool-registry.mjs';
import { discoverCancellations } from '../lib/nomination-cancel.mjs';

const cult = '0xf0f9D895aCa5c8678f706FB8216fa22957685A13';
const price = '(bytes,bytes,bytes[],bytes[],bytes[])';
const complexArguments = new Map([
  ['castVote', ['uint256','bool',snapshotType,'bytes[]']],
  ['castPauseVote', ['uint256','bool',snapshotType,'bytes[]']],
  ['anchorSnapshot', ['uint256',snapshotType]],
  ['openAutomatic', [price]], ['executeNext', [price]]
]);
const methods = (...signatures) => new Map(signatures.map(s => [id(s).slice(0, 10), s]));
const contracts = new Map([
  [cult, methods('approve(address,uint256)')],
  [distributor, methods('deposit(uint256,uint256)', 'withdraw(uint256,uint256)', 'claimCULT(uint256)')],
  [legacy, methods('queue(uint256)', 'execute(uint256)')],
  [delegatee, methods('vote(uint256)')],
  [vault, methods('stakeDonations()', 'harvest()', 'requestDistribution()')],
  [governor, methods('cancel(uint256)', 'proposeModuleChange(address,bool,string)', 'proposeExit(address,uint256,string)',
    'proposeReinvestmentInterval(uint256,string)', 'proposeTrusteeSlot(address,uint8,address,string)',
    'castVote(uint256,bool,' + snapshotType + ',bytes[])', 'castPauseVote(uint256,bool,' + snapshotType + ',bytes[])',
    'anchorSnapshot(uint256,' + snapshotType + ')', 'announceModuleRound()', 'executeExit(uint256)',
    'openAutomatic(' + price + ')', 'executeNext(' + price + ')', 'finalize()')]
]);
const pool = methods('collectFees()', 'addIdleToPosition()', 'observeRange()',
  ...Object.values(trusteeMethods).map(item => item.signature));
const same = (a, b) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
export const validHash = hash => typeof hash === 'string' && /^0x[0-9a-f]{64}$/i.test(hash) && BigInt(hash) !== 0n;

function check(ok) {
  if (!ok) throw new Error('Transaction check failed');
}

// Single calls only. Even a valid aggregate cannot enter through this path.
export function transaction(wallet, destination, input) {
  check(wallet?.mainnet === true && ['Safe', 'MetaMask'].includes(wallet.name));
  const from = getAddress(wallet.address), to = getAddress(destination);
  check(BigInt(from) && BigInt(to) && from !== to && to !== multicall);
  check(typeof input === 'string' && /^0x[0-9a-f]{8}(?:[0-9a-f]{64})*$/i.test(input));
  const data = input.toLowerCase();
  const signature = (contracts.get(to) ?? pool).get(data.slice(0, 10));
  check(signature);
  const method = signature.split('(')[0];
  const params = complexArguments.get(method) ?? signature.slice(method.length + 1, -1).split(',').filter(Boolean);
  const args = decode(params, '0x' + data.slice(10));
  if (to === cult) check(args[0] === distributor && args[1] < 2n ** 256n - 1n);
  if (to === distributor) check(!args[0] && (method === 'claimCULT' || args[1] > 0n));
  if (method === 'performUpkeep') check(args[0] === '0x' + '1'.padStart(64, '0'));
  if (method === 'cancel') check(args[0] > 0n && args[0] <= Number.MAX_SAFE_INTEGER);
  return { method, tx: Object.freeze({ from, to, data, value: '0x0' }) };
}

// Only this builder can create a reviewed aggregate. It accepts public
// maintenance entries, never a list of caller-supplied targets and bytes.
const batches = new WeakMap();
export function maintenanceTransaction(wallet, entries) {
  check(Array.isArray(entries) && entries.length > 0);
  check(chosen(entries, entries.map(() => true)).length === entries.length);
  const parts = entries.map(entry => {
    const { to, data } = directMaintenance(entry);
    return transaction(wallet, to, data);
  });
  const calls = parts.map(({tx}) => ({to: tx.to, data: tx.data}));
  if (parts.length === 1) return { ...parts[0], calls };
  check(new Set(calls.map(call => call.to + '/' + call.data)).size === calls.length);
  const {from} = parts[0].tx;
  check(from !== multicall);
  const payload = aggregateCall(calls.map(({to, data}) => [to, false, data]));
  const tx = Object.freeze({ from, ...payload, value: '0x0' });
  const priced = parts.some(({method}) => method === 'openAutomatic' || method === 'executeNext');
  batches.set(tx, { entries: entries.map(entry => ({ ...entry })), calls, priced });
  return { method:'aggregate3', tx, calls, priced };
}

async function checkPool(ctx, to) {
  if (contracts.has(to)) return;
  await assertSupportedPool(ctx, to);
}

async function nextSlot(ctx, tx) {
  // Price evidence needs to work at the earliest possible inclusion slot.
  const time = ctx.timestamp + 12;
  const [next] = await ctx.simulateBlocks([{
    blockOverrides: { time: '0x' + time.toString(16) }, calls: [tx]
  }]);
  check(Number(next.timestamp) === time && Number(next.number) === ctx.block + 1 &&
    next.calls.length === 1 && next.calls[0].status === '0x1' && !next.calls[0].error);
  return next.calls[0].returnData;
}

export async function preflight(tx, recheck, fetchImpl) {
  check(await recheck() === true);
  const { from, to, data } = tx;
  const { ok } = await readMainnet({ ok: async ctx => {
    if (to === multicall) {
      const batch = batches.get(tx);
      check(batch && tx.value === '0x0');
      await Promise.all([...new Set(batch.calls.map(call => call.to))].map(target => checkPool(ctx, target)));
      check(matchesBatch(batch.entries, await ctx.call(to, data, from), ctx.timestamp));
      if (batch.priced) check(matchesBatch(batch.entries, await nextSlot(ctx, tx), ctx.timestamp + 12));
      return true;
    }
    await checkPool(ctx, to);
    const result = await ctx.call(to, data, from);
    check(typeof result === 'string' && /^0x(?:[0-9a-f]{64})*$/i.test(result));
    if (to === cult) check(decode(['bool'], result)[0]);
    if (to === distributor || to === legacy || !contracts.has(to)) check(result === '0x');
    if (to === vault) {
      const stake = data === encode('stakeDonations()');
      check(decode(stake ? ['uint256','uint256'] : ['uint256'], result)[0] > 0n);
    }
    if (to === delegatee) check(decode(['bool','uint256'], result)[1] > 0n);
    if (to === governor) {
      const method = contracts.get(to).get(data.slice(0, 10)).split('(')[0];
      if (method === 'cancel') {
        // The Governor also supports canceling other kinds of proposals.
        // This interface only offers the sender's live pool nominations.
        const available = await discoverCancellations(ctx, from);
        check(result === '0x' && available.some(item => encode('cancel(uint256)', item.id) === data));
      }
      else if (['anchorSnapshot', 'executeExit'].includes(method)) check(result === '0x');
      else check(decode(['uint256'], result)[0] > 0n || method === 'finalize');
      if (method === 'openAutomatic' || method === 'executeNext') {
        check(same(await nextSlot(ctx, tx), result));
      }
    }
    return true;
  } }, fetchImpl);
  check(ok);
}

export async function transactionResult(hash, tx, fetchImpl) {
  check(validHash(hash));
  const { status } = await readMainnet({ status: async ctx => {
    const receipt = await ctx.receipt(hash);
    if (receipt === null) return { outcome: 'pending' };
    check(same(receipt.transactionHash, hash) && validHash(receipt.blockHash) &&
      same(receipt.from, tx.from) && same(receipt.to, tx.to) &&
      ['0x0','0x1'].includes(receipt.status) && /^0x[1-9a-f][0-9a-f]*$/i.test(receipt.blockNumber) &&
      Number(receipt.blockNumber) <= ctx.block);
    const [block, mined] = await Promise.all([ctx.header(receipt.blockNumber), ctx.transaction(hash)]);
    check(same(block.number, receipt.blockNumber) && same(mined.blockNumber, receipt.blockNumber) &&
      same(block.hash, receipt.blockHash) && same(mined.blockHash, receipt.blockHash) &&
      same(mined.hash, hash) && same(mined.from, tx.from) && same(mined.to, tx.to) &&
      same(mined.input, tx.data) && mined.value === tx.value);
    return { outcome: receipt.status === '0x1' ? 'included' : 'reverted', receipt };
  } }, fetchImpl);
  return status;
}

export async function transactionStatus(hash, tx, fetchImpl) {
  return (await transactionResult(hash, tx, fetchImpl)).outcome;
}
