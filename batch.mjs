import { aggregate, aggregateCall, decode, encode } from './multicall.mjs';
import { governor, delegatee, distributor } from './legacy.mjs';
import { vault } from './vault.mjs';
import { poolCall, poolOperation, poolOutcome } from './pools.mjs';
import { treasuryOperation, treasuryOutcome } from './treasury.mjs';
import { roundCall, roundOperation, roundOutcome } from './round.mjs';

// These public methods do not require the visitor to be the immediate caller.
// Never use the proposal's own targets or data as calls in this batch.
function operation(entry) {
  const { kind, id } = entry;
  switch (kind) {
    case 'round': return roundOperation(entry);
    case 'pool': return poolOperation(entry);
    case 'treasury': return treasuryOperation(entry);
    case 'stake': return [vault, true, encode('stakeDonations()')];
    case 'harvest': return [vault, true, encode('harvest()')];
    case 'request': return [vault, true, encode('requestDistribution()')];
    case 'queue': return [governor, true, encode('queue(uint256)', id)];
    case 'execute': return [governor, true, encode('execute(uint256)', id)];
    case 'vote': return [delegatee, true, encode('vote(uint256)', id)];
    default: throw new Error('Unknown maintenance action');
  }
}

// Never send simulation wrappers, proposal payloads or contingent calls.
export function directMaintenance(entry) {
  if (entry.fork || entry.afterStake || entry.afterFinalize) throw new Error('Not yet available');
  const [to, , data] = entry.kind === 'pool' ? poolCall(entry)
    : entry.kind === 'round' ? roundCall(entry) : operation(entry);
  return { to, data };
}

function outcome(entry, [ok, raw], timestamp) {
  if (entry.kind === 'round') return roundOutcome(entry, [ok, raw], timestamp);
  if (entry.kind === 'pool') return poolOutcome(entry, [ok, raw]);
  if (entry.kind === 'treasury') return treasuryOutcome(entry, [ok, raw]);
  if (!ok) return 'failed';
  if (entry.kind === 'stake') {
    const [principal, forwarded] = decode(['uint256', 'uint256'], raw);
    if (principal === 0n && forwarded === 0n) return 'empty';
    if (principal !== entry.principal || forwarded !== entry.forwarded) return 'changed';
  } else if (entry.kind === 'harvest') {
    const [forwarded] = decode(['uint256'], raw);
    if (forwarded === 0n) return 'empty';
    if (forwarded !== entry.forwarded) return 'changed';
  } else if (entry.kind === 'vote') {
    const [support, weight] = decode(['bool', 'uint256'], raw);
    if (support !== entry.support || weight !== entry.weight) return 'changed';
  } else if (entry.kind === 'request') {
    const [proposal] = decode(['uint256'], raw);
    if (proposal !== BigInt(entry.id)) return 'changed';
  } else if (raw !== '0x') {
    throw new Error('Unexpected Governor result');
  }
  return 'success';
}

// Run the reviewed list in order in one eth_call, allowing individual failures.
export async function simulateBatch({ call, timestamp }, entries) {
  if (!entries.length) throw new Error('No maintenance to simulate');
  const results = await aggregate(call, entries.map(operation));
  return entries.map((entry, i) => outcome(entry, results[i], timestamp));
}

// The strict wallet call contains no diagnostic reads. Pool and round
// postconditions are checked separately in simulateBatch above.
export function matchesBatch(entries, raw, timestamp) {
  const [rows] = decode(['tuple(bool,bytes)[]'], raw);
  return rows.length === entries.length && rows.every(([ok, result], i) => {
    if (!ok) return false;
    const entry = entries[i];
    if (entry.kind === 'round' && entry.action === 'notice') {
      return decode(['uint256'], result)[0] === BigInt(timestamp + 7 * 86400);
    }
    if (entry.kind === 'pool' || entry.kind === 'round') return result === '0x';
    return outcome(entry, [ok, result], timestamp) === 'success';
  });
}

// Carry a simulated distribution proposal into its first active block. A new
// deposit cannot change a snapshot taken before this simulated batch.
export async function simulateVote({ call, simulateBlocks, block }, entries, index) {
  const request = entries[index];
  if (request.kind !== 'request') throw new Error('Invalid distribution request');
  const { id } = request;
  const [delay] = decode(['uint256'], await call(governor, encode('votingDelay()')));
  const snapshot = block + 1 + Number(delay);
  const opening = snapshot + 1;
  if (!Number.isSafeInteger(opening)) throw new Error('Invalid voting window');
  const blocks = await simulateBlocks([
    { calls: [aggregateCall(entries.map(operation)),
      { to: governor, data: encode('proposals(uint256)', id) }] },
    { blockOverrides: { number: '0x' + opening.toString(16) }, calls: [
      { to: governor, data: encode('state(uint256)', id) },
      { to: distributor, data: encode('getPastVotes(address,uint256)', delegatee, snapshot) },
      { to: delegatee, data: encode('vote(uint256)', id) },
      { to: governor, data: encode('getReceipt(uint256,address)', id, delegatee) },
      { to: governor, data: encode('quorumVotes()') }
    ] }
  ]);
  const [batch, record] = blocks[0].calls;
  const [state, past, vote, receipt, minimum] = blocks.at(-1).calls;
  if (Number(blocks[0].number) !== block + 1 || Number(blocks.at(-1).number) !== opening ||
      [batch, record, state, past, receipt, minimum].some(row => row?.status !== '0x1')) {
    throw new Error('Incomplete voting simulation');
  }
  const [rows] = decode(['tuple(bool,bytes)[]'], batch.returnData);
  const [proposal, proposer, , start, end] = decode(
    ['uint256', 'address', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'bool', 'bool'],
    record.returnData
  );
  if (rows.length !== entries.length || outcome(request, rows[index]) !== 'success' ||
      proposal !== BigInt(id) || proposer !== vault || start !== BigInt(snapshot) || end < opening ||
      decode(['uint8'], state.returnData)[0] !== 1n) throw new Error('Request changed');
  if (request.afterStake) {
    const deposit = entries.findIndex(entry => entry.kind === 'stake');
    if (deposit < 0 || deposit >= index || outcome(entries[deposit], rows[deposit]) !== 'success') {
      throw new Error('Stake changed');
    }
  }
  const [weight] = decode(['uint256'], past.returnData);
  const [voted, choice, recorded] = decode(['bool', 'uint8', 'uint256'], receipt.returnData);
  if (vote.status === '0x0' && vote.error?.code === 3 && !voted) return 'failed';
  const [support, cast] = decode(['bool', 'uint256'], vote.returnData);
  if (vote.status !== '0x1' || !support || !voted || choice !== 1n ||
      weight === 0n || cast !== weight || recorded !== weight) throw new Error('Invalid vote');
  // The legacy Governor requires a minimum YES weight and more YES than NO.
  // A receipt proves one vote only. Other voters can change the final result.
  const [quorum] = decode(['uint256'], minimum.returnData);
  if (!quorum) throw new Error('Invalid legacy vote minimum');
  return { weight, quorum, blocks: opening - block - 1 };
}

// Rehearse the original batch and the later Governor call in two simulated
// blocks. The node carries the queue forward only within this one request.
export async function simulateDelay({ simulateBlocks, timestamp }, entries, index) {
  const { kind, id, delay } = entries[index];
  if (kind !== 'queue' || !Number.isSafeInteger(delay) || delay <= 0) throw new Error('Invalid queue');
  const start = timestamp + 12;
  const eta = start + delay;
  const step = (at, calls) => ({ blockOverrides: { time: '0x' + at.toString(16) }, calls });
  const read = method => ({ to: governor, data: encode(method + '(uint256)', id) });
  const [first, later] = await simulateBlocks([
    step(start, [aggregateCall(entries.map(operation)), read('proposals')]),
    step(eta, [read('state'), read('execute'), read('state')])
  ]);
  const [batch, record] = first.calls;
  const [before, execution, after] = later.calls;
  if (Number(first.timestamp) !== start || Number(later.timestamp) !== eta ||
      [batch, record, before, after].some(row => row.status !== '0x1')) {
    throw new Error('Incomplete simulation');
  }
  const [rows] = decode(['tuple(bool,bytes)[]'], batch.returnData);
  const [proposal, , queuedFor] = decode(
    ['uint256', 'address', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'bool', 'bool'],
    record.returnData
  );
  if (rows.length !== entries.length || !rows[index][0] || rows[index][1] !== '0x' ||
      proposal !== BigInt(id) || queuedFor !== BigInt(eta) || decode(['uint8'], before.returnData)[0] !== 5n) {
    throw new Error('Queue changed');
  }
  const [state] = decode(['uint8'], after.returnData);
  if (execution.status === '0x1' && execution.returnData === '0x' && state === 7n) return 'success';
  if (execution.status === '0x0' && execution.error?.code === 3 && state === 5n) return 'failed';
  throw new Error('Unknown execution result');
}
