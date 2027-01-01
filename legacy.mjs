import { delegatee } from './deployment.mjs';
export { delegatee };
import { aggregate, encode, decode } from './multicall.mjs';
import { Revert } from './rpc.mjs';
import { vault } from './vault.mjs';

export const governor = '0x0831172B9b136813b0B35e7cc898B1398bB4d7e7';
export const distributor = '0x2d77B594B9BBaED03221F7c63Af8C4307432daF1';
const timelock = '0x2686Ca30eDB7EC24FbB7cE39B7ef242dCE035945';
const ACTIVE = 1, SUCCEEDED = 4, QUEUED = 5;
const grant = '_setInvesteeDetails(address)';

function check(ok) {
  if (!ok) throw new Error('Unexpected legacy contract response');
}

function number(value) {
  check(Number.isSafeInteger(Number(value)));
  return Number(value);
}

// Discover eligibility separately before simulating the chosen calls together.
async function views(call, requests) {
  const inputs = requests.map(([to, signature, ...args]) => [to, true, encode(signature, ...args)]);
  const rows = await aggregate(call, inputs);
  return rows.map(([ok, bytes]) => {
    check(ok);
    return bytes;
  });
}

const uint = raw => decode(['uint256'], raw)[0];
const address = raw => decode(['address'], raw)[0];
const flag = raw => decode(['bool'], raw)[0];

async function configuration(call) {
  const [lock, token, admin, owner, delay, grace, count, latest, guardian,
    staking, voter, target, recipient, delegation] = await views(call, [
    [governor, 'timelock()'], [governor, 'dCult()'], [governor, 'admin()'],
    [timelock, 'admin()'], [timelock, 'delay()'], [timelock, 'GRACE_PERIOD()'],
    [governor, 'proposalCount()'], [governor, 'latestProposalIds(address)', vault],
    [distributor, 'checkHighestStaker(uint256,address)', 0, vault],
    [vault, 'STAKING()'], [vault, 'legacyDelegate()'], [delegatee, 'GOVERNOR()'],
    [delegatee, 'DISTRIBUTOR()'], [distributor, 'delegates(address)', vault]
  ]);
  check(address(lock) === timelock && address(admin) === timelock && address(owner) === governor);
  check(address(token) === distributor && address(staking) === distributor && address(recipient) === distributor);
  check(address(target) === governor && address(voter) === delegatee && address(delegation) === delegatee);
  check(uint(delay) > 0n && uint(grace) > 0n && uint(latest) <= uint(count));
  return {
    delay: number(uint(delay)), grace: number(uint(grace)), guardian: flag(guardian),
    count: number(uint(count)), latest: number(uint(latest))
  };
}

// A successful proposal may still be awaiting queueing years later.
async function proposalStates(call, count) {
  const states = [null]; // one-based proposal IDs
  for (let first = 1; first <= count; first += 120) {
    const size = Math.min(120, count + 1 - first);
    const ids = Array.from({ length: size }, (_, i) => [governor, 'state(uint256)', first + i]);
    const rows = await views(call, ids);
    for (const row of rows) {
      const state = number(uint(row));
      check(state <= 7);
      states.push(state);
    }
  }
  return states;
}

function readActions(raw) {
  const [targets, values, signatures, inputs] = decode(['address[]', 'uint256[]', 'string[]', 'bytes[]'], raw);
  check(targets.length > 0 && [values, signatures, inputs].every(a => a.length === targets.length));
  return targets.map((target, i) => {
    const signature = signatures[i], data = inputs[i], value = values[i];
    const registration = target === governor && signature === grant && value === 0n;
    // A repeated selector or trailing bytes do not encode the one required address.
    const recipient = registration && /^0x0{24}[0-9a-f]{40}$/i.test(data) ? address(data) : null;
    return { target, signature, data, value, registration, recipient };
  });
}

async function proposal(ctx, config, id, state) {
  const { call, block, timestamp } = ctx;
  const reads = [[governor, 'proposals(uint256)', id], [governor, 'getActions(uint256)', id]];
  if (state === ACTIVE) reads.push([governor, 'getReceipt(uint256,address)', id, delegatee]);
  const [record, rawActions, receipt] = await views(call, reads);
  const [recordId, , eta, start, end, , , , cancelled, executed] = decode(
    ['uint256', 'address', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'bool', 'bool'], record
  );
  check(recordId === BigInt(id) && start < end && !cancelled && !executed);
  const actions = readActions(rawActions);
  if (state === ACTIVE) {
    check(start < block && block <= end && eta === 0n);
    const [voted] = decode(['bool', 'uint8', 'uint256'], receipt);
    if (voted) return;
    const [past, policy] = await views(call, [
      [distributor, 'getPastVotes(address,uint256)', delegatee, start],
      [delegatee, 'supportsDistribution(uint256)', id]
    ]);
    if (uint(past) === 0n) return;
    const result = await call(delegatee, encode('vote(uint256)', id));
    const [support, weight] = decode(['bool', 'uint256'], result);
    check(weight === uint(past) && support === flag(policy));
    check(support === (actions.length === 1 && actions[0].recipient === distributor));
    return { kind: 'vote', id, actions, support, weight };
  }

  check(block > end && (state === QUEUED ? eta > 0n : eta === 0n));
  const expires = number(eta) + config.grace;
  if (state === QUEUED && (timestamp < eta || timestamp >= expires)) return;
  const kind = state === SUCCEEDED ? 'queue' : 'execute';
  check(await call(governor, encode(kind + '(uint256)', id)) === '0x');
  return state === QUEUED
    ? { kind, id, actions, eta: number(eta), expires }
    : { kind, id, actions, delay: config.delay };
}

async function eligible(simulate) {
  try {
    return await simulate();
  } catch (error) {
    // A contract rejection disqualifies that call. A failed read invalidates the scan.
    if (!(error instanceof Revert)) throw error;
  }
}

export async function readLegacy(ctx) {
  const config = await configuration(ctx.call);
  const states = await proposalStates(ctx.call, config.count);
  const checks = [];
  for (const [id, state] of states.entries()) {
    if ([SUCCEEDED, QUEUED, ACTIVE].includes(state)) {
      checks.push(eligible(() => proposal(ctx, config, id, state)));
    }
  }
  if (config.guardian && (!config.latest || states[config.latest] > ACTIVE)) {
    checks.push(eligible(async () => {
      const id = number(uint(await ctx.call(vault, encode('requestDistribution()'))));
      check(id === config.count + 1);
      return { kind: 'request', id };
    }));
  }
  return (await Promise.all(checks)).filter(Boolean);
}

// A deposit can make the vault a Guardian in the very same block. Read the
// resulting voting power and try the fixed request within one disposable call.
export async function afterStake({ call }, stake) {
  const votes = [distributor, true, encode('getVotes(address)', delegatee)];
  const rows = await aggregate(call, [
    votes, [vault, true, encode('stakeDonations()')], votes,
    [distributor, true, encode('checkHighestStaker(uint256,address)', 0, vault)],
    [governor, true, encode('proposalCount()')],
    [vault, true, encode('requestDistribution()')],
    [governor, true, encode('latestProposalIds(address)', vault)]
  ]);
  check(rows.every(([ok], i) => ok || i === 5));
  const [before, result, after, guardian, count, request, latest] = rows.map(([, raw]) => raw);
  const [principal, forwarded] = decode(['uint256', 'uint256'], result);
  check(principal === stake.principal && forwarded === stake.forwarded);
  const weight = uint(after);
  check(weight === uint(before) + principal);
  if (!rows[5][0]) return { weight };
  const id = number(uint(request));
  check(flag(guardian) && id === number(uint(count)) + 1 && id === number(uint(latest)));
  return { weight, request: { kind: 'request', id, afterStake: true } };
}
