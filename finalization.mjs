import { activationBlock, governor } from './deployment.mjs';
import { aggregate, decode, encode } from './multicall.mjs';
import { formatCult } from './vault.mjs';

const gov = (...args) => [governor, false, encode(...args)];
const proposal = raw => decode(['address', 'uint64', 'uint64', 'address', 'uint96', 'bytes32',
  'bytes32', 'uint256', 'uint256', 'uint256', 'uint8'], raw);
const result = { 2: 'rejected', 3: 'approved', 5: 'applied', 6: 'stale', 7: 'revoked', 8: 'paused' };
const fields = ['moduleCategory', null, 'ballotModules', 'exitBps', 'trusteeChanges', 'trusteeChanges', 'intervalOf'];

function check(ok) {
  if (!ok) throw new Error('Incomplete decision simulation');
}

function number(raw) {
  const value = Number(decode(['uint256'], raw)[0]);
  check(Number.isSafeInteger(value));
  return value;
}

async function views(ctx, calls) {
  const rows = await aggregate(ctx.call, calls);
  check(rows.every(([ok]) => ok));
  return rows.map(([, raw]) => raw);
}

// Read the terms stored by the Governor, even if a nominated or delisted
// module has stopped answering. Do not trust proposer text or module labels.
function terms(item, raw) {
  switch (item.action) {
    case 0:
      item.category = number(raw);
      check([1, 2].includes(item.category));
      break;
    case 2: {
      const [modules] = decode(['address[]'], raw);
      check(modules.length > 0 && modules.length <= 10 &&
        modules.every((address, i) => BigInt(address) > (i ? BigInt(modules[i - 1]) : 0n)));
      item.modules = [...modules];
      break;
    }
    case 3:
      item.exitBps = number(raw);
      check(item.exitBps === 10000 || (item.exitBps > 0 && item.exitBps <= 1000));
      break;
    case 4:
    case 5: {
      const [previous, next, slot] = decode(['address', 'address', 'uint8'], raw);
      check(previous !== next && slot <= 1n);
      item.trustee = { previous, next, slot: Number(slot) };
      break;
    }
    case 6:
      item.interval = number(raw);
      check([15, 30, 60].includes(item.interval / 86400));
      break;
  }
}

function describe({ id, action, recipient, status, amount, modules, trustee, category, exitBps, interval }) {
  const prefix = '#' + id + ' · ';
  if (action === 2) {
    const effect = {
      approved: 'Approve reinvestment. Settlement requires a separate call.',
      expired: 'Close the reinvestment ballot without a verified snapshot.',
      paused: 'Record a 30-day pause from the close of voting.',
      revoked: 'Cancel the unpaid reinvestment.'
    }[status];
    return prefix + effect + '\nUp to ' + formatCult(amount) + ' ETH worth of CULT · ' + modules.join('\n');
  }
  const failed = status === 'rejected' ? 'Rejected · ' : status === 'stale' ? 'No longer applicable · ' : '';
  let text;
  if (action === 0) text = 'Register ' + (category === 1 ? 'Standard' : 'Stable') + ' module ' + recipient;
  if (action === 1) text = 'Delist module ' + recipient;
  if (action === 3) {
    text = exitBps === 10000 ? 'Retire module ' + recipient + ' and authorize a full withdrawal'
      : 'Authorize a ' + exitBps / 100 + '% withdrawal from ' + recipient;
    if (!failed) text += '. Withdrawal requires a separate call';
  }
  if (trustee) {
    const seat = address => BigInt(address) ? address : 'vacant';
    text = (trustee.slot ? 'Second' : 'First') + (action === 5 ? ' nomination trustee' : ' trustee for ' + recipient)
      + ' · ' + seat(trustee.previous) + ' → ' + seat(trustee.next);
  }
  if (action === 6) text = 'Set the wait after future reinvestments to ' + interval / 86400 + ' days';
  return prefix + failed + text + '.';
}

// finalize() returns only a payment ID. Read the actual records immediately
// before and after it in the same eth_call. A passed vote can be stale, and
// a delisting or full exit can revoke even an already approved allocation.
export async function finalization(ctx, allocation, queue) {
  const [first, last] = (await views(ctx, [gov('firstInRound()'), gov('lastInRound()')])).map(number);
  check(first <= last && !!first === !!last);
  const ids = [...new Set([first, last].filter(Boolean))];
  if (allocation) {
    check(!ids.includes(allocation));
    ids.push(allocation);
  }
  const records = ids.map(id => gov('proposals(uint256)', id));
  const rows = await views(ctx, [...records, gov('finalize()'), ...records, ...ids.map(id => gov('actionOf(uint256)', id))]);
  const queueHead = number(rows[ids.length]);
  check(!queueHead || queueHead === allocation);
  const outcomes = [];
  for (const [index, id] of ids.entries()) {
    const before = proposal(rows[index]);
    const after = proposal(rows[ids.length + 1 + index]);
    const action = number(rows[2 * ids.length + 1 + index]);
    const [, block, closes, recipient, amount, , , , , , prior] = before;
    const recorded = after[10];
    check(action <= 6 && (action === 2) === (id === allocation));
    check(block >= activationBlock && block <= ctx.block && closes > 0n && prior <= 8n);
    check(before.every((value, i) => i === 10 || value === after[i]));
    const due = prior === 0n && closes <= ctx.timestamp;
    if (action === 2) {
      check(amount > 0n && prior === (queue ? 3n : 0n) && (recorded === 3n) === !!queueHead);
    }
    if (!due && !(action === 2 && recorded === 7n)) {
      check(recorded === prior);
      continue;
    }
    check(!!BigInt(recipient) === [0, 1, 3, 4].includes(action));
    const allowed = action === 2 ? [2n, 3n, 7n, 8n] : action === 3 ? [2n, 3n] :
      action === 6 ? [2n, 5n] : [2n, 5n, 6n];
    check(allowed.includes(recorded));
    const status = action === 2 && recorded === 2n ? 'expired' : result[recorded];
    outcomes.push({ id, action, status, recipient, ...(action === 2 && { amount }) });
  }
  check(outcomes.length > 0);
  const details = outcomes.filter(item => fields[item.action]);
  if (details.length) {
    const values = await views(ctx, details.map(({ action, id }) => gov(fields[action] + '(uint256)', id)));
    details.forEach((item, i) => terms(item, values[i]));
  }
  const funding = outcomes.find(item => item.action === 2);
  return { kind: 'treasury', action: 'finalize', id: funding?.id ?? 0, amount: funding?.amount, queueHead,
    decision: funding?.status ?? 'administrative', outcomes, decisions: outcomes.map(describe).join('\n') };
}
