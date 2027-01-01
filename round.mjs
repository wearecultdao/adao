import { aggregate, aggregateCall, decode, encode } from './multicall.mjs';
import { calldata, governor, snapshot, snapshotType } from './treasury.mjs';
import { activationBlock } from './deployment.mjs';

const noticePeriod = 7 * 86400;
const cooldown = 30 * 86400;
const read = (signature, ...args) => [governor, false, encode(signature, ...args)];
const uint = raw => decode(['uint256'], raw)[0];
const record = raw => decode(['address', 'uint64', 'uint64', 'address', 'uint96', 'bytes32',
  'bytes32', 'uint256', 'uint256', 'uint256', 'uint8'], raw);

function check(ok) {
  if (!ok) throw new Error('Incomplete administrative round check');
}

async function views(ctx, inputs) {
  const rows = await aggregate(ctx.call, inputs);
  check(rows.every(([ok]) => ok));
  return rows.map(([, raw]) => raw);
}

// Both calls can succeed without doing work. Inspect the Governor immediately
// before and after the action, including when it runs within a larger batch.
export function roundCall({ kind, action, id, witness }) {
  check(kind === 'round' && (action === 'notice' || action === 'anchor'));
  const notice = action === 'notice';
  if (!notice) check(Number.isSafeInteger(id) && id > 0);
  const input = notice ? encode('announceModuleRound()')
    : calldata('anchorSnapshot', ['uint256', snapshotType], [id, witness]);
  return [governor, true, input];
}

export function roundOperation(entry) {
  const status = entry.action === 'notice' ? read('moduleOpensAt()') : read('proposals(uint256)', entry.id);
  const { to, data } = aggregateCall([status, roundCall(entry), status]);
  return [to, true, data];
}

export function roundOutcome(entry, [ok, raw], timestamp) {
  check(ok);
  const [rows] = decode(['tuple(bool,bytes)[]'], raw);
  check(rows.length === 3 && rows[0][0] && rows[2][0]);
  const [[, before], [success, result], [, after]] = rows;
  if (!success) return 'failed';
  if (entry.action === 'notice') {
    const opens = uint(after);
    check(uint(result) === opens);
    if (uint(before) || !opens) return 'empty';
    if (timestamp !== undefined) check(opens === BigInt(timestamp + noticePeriod));
    return 'success';
  }
  check(entry.action === 'anchor' && result === '0x');
  const prior = record(before), next = record(after);
  if (BigInt(prior[6]) || !BigInt(next[6])) return 'empty';
  check(!prior[7] && next[7] > 0n && prior.every((v, i) => i === 6 || i === 7 || v === next[i]));
  return prior[2] === BigInt(entry.closesAt) && !prior[10] ? 'success' : 'changed';
}

async function verified(ctx, entry) {
  const [to, , data] = roundOperation(entry);
  const status = roundOutcome(entry, [true, await ctx.call(to, data)], ctx.timestamp);
  check(status === 'success');
  return entry;
}

export async function readRound(ctx) {
  const [launched, opens, first, last, closes] = (await views(ctx, [
    read('initialModuleCount()'), read('moduleOpensAt()'), read('firstInRound()'),
    read('lastInRound()'), read('roundClosesAt()')
  ])).map(uint);
  check(launched <= 2n && first <= last && !!first === !!last && !!first === !!closes);
  check(last <= Number.MAX_SAFE_INTEGER && closes <= Number.MAX_SAFE_INTEGER);
  if (launched !== 2n || opens) return [];
  if (!first || ctx.timestamp >= closes + BigInt(cooldown)) {
    return [await verified(ctx, { kind: 'round', action: 'notice' })];
  }
  if (ctx.timestamp >= closes) return [];

  // Admission has two independent slots. Reinvestment IDs may be interleaved
  // and are handled by the Treasury reader with their own voting window.
  const ids = [...new Set([Number(first), Number(last)])];
  const data = await views(ctx, ids.flatMap(id => [
    read('actionOf(uint256)', id), read('proposals(uint256)', id)
  ]));
  const proofs = new Map();
  const entries = await Promise.all(ids.map(async (id, i) => {
    const action = uint(data[2 * i]);
    const [, height, end, , , , root, quorum, , , state] = record(data[2 * i + 1]);
    check(action <= 6n && state <= 8n && !!BigInt(root) === !!quorum);
    check(height >= activationBlock && height <= ctx.block && end > 0n && end <= closes);
    if (action === 2n || state || BigInt(root) || end <= ctx.timestamp || height === BigInt(ctx.block)) return;
    if (!proofs.has(height)) proofs.set(height, snapshot(ctx, Number(height)));
    return verified(ctx, { kind: 'round', action: 'anchor', id, closesAt: Number(end), witness: await proofs.get(height) });
  }));
  return entries.filter(Boolean);
}
