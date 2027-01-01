import { aggregate, aggregateCall, decode, encode } from './multicall.mjs';
import { distributor } from './legacy.mjs';
import { vault } from './vault.mjs';
import { poolGovernor, readPoolRegistry, registry } from './pool-registry.mjs';
export { poolGovernor };

const cult = '0xf0f9D895aCa5c8678f706FB8216fa22957685A13';
const methods = {
  fees: 'collectFees()', add: 'addIdleToPosition()',
  observe: 'observeRange()', rebalance: 'performUpkeep(bytes)', exit: 'executeExit(uint256)'
};
const positionTypes = ['uint256', 'int24', 'int24', 'uint128'];
const rebalanceData = '0x' + '1'.padStart(64, '0'); // abi.encode(uint8(1))
const read = (pool, signature, ...args) => [pool, false, encode(signature, ...args)];
const amount = raw => decode(['uint256'], raw)[0];

// Dynamically discovered targets must pass the registry and binding checks.
// Retain only the exact immutable actions prepared by this reader.
const verified = new WeakSet();
function entry({ label, pool, pair }, action, details, id) {
  const item = Object.freeze({ kind: 'pool', label, pool, pair, action, method: methods[action],
    details: Object.freeze(details), ...(id && { id }) });
  verified.add(item);
  return item;
}

export function poolCall(item) {
  if (!verified.has(item)) throw new Error('Unknown pool action');
  const { pool, action, id } = item;
  const args = action === 'rebalance' ? [rebalanceData] : action === 'exit' ? [id] : [];
  return [action === 'exit' ? poolGovernor : pool, true, encode(methods[action], ...args)];
}

// Routine calls return no data. Nest before/after checks inside the same
// eth_call so a successful no-op never counts as a distribution or observation.
export function poolOperation(item) {
  if (!verified.has(item)) throw new Error('Unknown pool action');
  const { pool, action } = item;
  if (action === 'exit') return item.details.external ? externalExitOperation(item) : exitOperation(item);
  const position = read(pool, 'getPosition()');
  // Registry membership can change during an earlier step of the same batch.
  const before = [read(registry, 'enabled(address)', pool), read(poolGovernor, 'retired(address)', pool), position];
  const after = [];
  if (action === 'fees') {
    for (const account of [vault, distributor]) {
      const balance = read(cult, 'balanceOf(address)', account);
      before.push(balance);
      after.push(balance);
    }
  } else if (action === 'observe') {
    const since = read(pool, 'outOfRangeSince()');
    before.push(since, read(pool, 'outOfRangeWait()'));
    after.push(since);
  } else {
    before.push(read(pool, action === 'add' ? 'hasIncoming()' : 'rebalanceMode()'));
    after.push(position);
  }
  const operation = poolCall(item);
  const { to, data } = aggregateCall([...before, operation, ...after]);
  return [to, true, data];
}

function evaluate(item, [ok, raw]) {
  const { action, details } = item;
  // Only the action may revert inside the nested aggregate. A failed outer
  // call means a required read failed, so the result is unknown.
  if (!ok) throw new Error('Pool check unavailable');
  const [resultRows] = decode(['tuple(bool,bytes)[]'], raw);
  if (action === 'exit') return details.external ? externalExitResult(item, resultRows) : exitResult(item, resultRows);
  const [enabled, retired, ...rows] = resultRows;
  if (!enabled?.[0] || !retired?.[0]) throw new Error('Missing module status');
  if (!decode(['bool'], enabled[1])[0] || decode(['bool'], retired[1])[0]) return 'changed';
  const index = action === 'fees' || action === 'observe' ? 3 : 2;
  const length = index + (action === 'fees' ? 3 : 2);
  if (rows.length !== length || rows.some(([valid], i) => i !== index && !valid)) {
    throw new Error('Incomplete pool simulation');
  }
  const [position, lower, upper, liquidity] = decode(positionTypes, rows[0][1]);
  if (!position) return 'empty';
  if (position !== details.position || lower !== BigInt(details.lower) || upper !== BigInt(details.upper)) {
    return 'changed';
  }
  const [success, result] = rows[index];
  if (!success) return 'failed';
  if (result !== '0x') throw new Error('Unexpected pool result');
  const before = rows[1][1];
  const after = rows[index + 1][1];
  if (action === 'fees') {
    // This captures both previously reserved and newly accrued fees. Checking
    // tokensOwed alone misses accrual. An empty collect would reset the timer.
    const vaultReceived = amount(after) - amount(before);
    const distributorReceived = amount(rows[5][1]) - amount(rows[2][1]);
    if (!vaultReceived && !distributorReceived) return 'empty';
    if (vaultReceived <= 0n || distributorReceived <= 0n) throw new Error('Unexpected fee distribution');
    return { vaultReceived, distributorReceived };
  }
  if (action === 'observe') {
    if (amount(before) || !amount(after)) return 'empty';
    return amount(rows[2][1]) === BigInt(details.wait) ? 'success' : 'changed';
  }
  const [next, lo, hi, added] = decode(positionTypes, after);
  if (action === 'add') {
    if (!decode(['bool'], before)[0]) return 'empty';
    return next === position && lower === lo && upper === hi && added > liquidity ? 'success' : 'changed';
  }
  if (decode(['uint8'], before)[0] !== 2n || !next || next === position || !added) return 'changed';
  return { nextLower: Number(lo), nextUpper: Number(hi) };
}

export function poolOutcome(entry, row) {
  const result = evaluate(entry, row);
  if (typeof result === 'string') return result;
  return Object.entries(result).every(([key, value]) => entry.details[key] === value) ? 'success' : 'changed';
}

async function candidates({ call, timestamp }, module) {
  const { pool, position } = module;
  const rows = await aggregate(call, [
    ...['checkRebalance()', 'lastCompoundTimestamp()', 'compoundInterval()', 'hasIncoming()',
      'outOfRangeWait()', 'outOfRangeSince()', 'rebalanceMode()', 'lastRebalanceTimestamp()',
      'automationRebalanceCooldown()'].map(sig => read(pool, sig)),
    read(pool, 'checkUpkeep(bytes)', '0x')
  ]);
  if (rows.some(([ok]) => !ok)) throw new Error('Incomplete pool reads');
  const [range, last, interval, incoming, wait, since, mode, opened, cooldown, upkeep] = rows.map(([, raw]) => raw);
  const [, tick, lo, hi] = decode(['bool', 'int24', 'int24', 'int24', 'uint128'], range);
  const [needed, data] = decode(['bool', 'bytes'], upkeep);
  if (needed ? !/^0x0{63}[1-4]$/.test(data) : data !== '0x') throw new Error('Invalid upkeep instruction');
  const [publicMode] = decode(['uint8'], mode);
  const staffed = module.trustees.some(address => BigInt(address) !== 0n);
  const [fresh] = decode(['bool'], incoming);
  const elapsed = BigInt(timestamp) > amount(last) + amount(interval);
  const delay = amount(wait);
  const observed = amount(since);
  const timer = amount(cooldown);
  if (lo >= hi || publicMode > 2n || delay > 365n * 86400n || timer < 86400n || timer > 7n * 86400n) {
    throw new Error('Invalid pool configuration');
  }
  const actions = [];
  const add = (action, extra) => actions.push(entry(module, action, {
    position, lower: Number(lo), upper: Number(hi), ...extra
  }));
  if (elapsed) add('fees');
  // Direct observation remains public in manual mode. The lower boundary
  // itself is in range for this clock, unlike checkRebalance's headline bool.
  if (delay && !observed && (tick < lo || tick >= hi)) add('observe', { wait: Number(delay) });
  // checkUpkeep returns just one prioritized action. Check fresh capital
  // independently, even if a fee collection is due or would do nothing.
  // An in-range trigger does not need the separate observed departure wait.
  const observedLongEnough = !delay || (tick > lo && tick < hi) ||
    (observed > 0n && BigInt(timestamp) >= observed + delay);
  if (publicMode === 2n && staffed && needed && data === rebalanceData &&
      BigInt(timestamp) >= amount(opened) + timer && observedLongEnough) add('rebalance');
  if (fresh) add('add');
  const simulations = await Promise.all(actions.map(async candidate => {
    const [to, , calldata] = poolOperation(candidate);
    const result = evaluate(candidate, [true, await call(to, calldata)]);
    if (typeof result === 'object') return entry(module, candidate.action, { ...candidate.details, ...result });
    if (result === 'success') return candidate;
    if (result === 'changed') throw new Error('Inconsistent pool simulation');
  }));
  // A top-up remains a separate alternative if the visitor skips a rebalance.
  return simulations.filter(Boolean);
}

// An external strategy need not use NFTs or implement terminated(). Only
// claim the Governor transition. executeExit itself checks the runtime,
// partial cooldown and activeUnits() or getPosition() for a partial order.
function externalExitOperation({ pool, id }) {
  const pending = read(poolGovernor, 'pendingExit(address)', pool);
  const { to, data } = aggregateCall([
    pending, read(poolGovernor, 'exitBps(uint256)', id),
    [poolGovernor, true, encode('executeExit(uint256)', id)],
    pending, read(poolGovernor, 'state(uint256)', id)
  ]);
  return [to, true, data];
}

function externalExitResult({ id, details }, rows) {
  if (rows.length !== 5 || rows.some(([ok], i) => !ok && i !== 2)) throw new Error('Incomplete withdrawal check');
  if (!amount(rows[0][1])) return 'empty';
  if (amount(rows[0][1]) !== BigInt(id) || amount(rows[1][1]) !== BigInt(details.bps)) return 'changed';
  if (!rows[2][0]) return 'failed';
  if (rows[2][1] !== '0x' || amount(rows[3][1]) !== 0n || amount(rows[4][1]) !== 5n) {
    throw new Error('Unconfirmed withdrawal');
  }
  return { external: true };
}

// A full V3 exit may retire a pool with no position at all. A partial one
// must reduce the existing NFT.
function exitOperation({ pool, id }) {
  const position = read(pool, 'getPosition()');
  const pending = read(poolGovernor, 'pendingExit(address)', pool);
  const balances = [vault, distributor].map(account => read(cult, 'balanceOf(address)', account));
  const { to, data } = aggregateCall([
    position, pending, read(poolGovernor, 'exitBps(uint256)', id), ...balances,
    [poolGovernor, true, encode('executeExit(uint256)', id)],
    position, pending, read(poolGovernor, 'state(uint256)', id), read(pool, 'terminated()'), ...balances
  ]);
  return [to, true, data];
}

function exitResult({ id, details }, rows) {
  if (rows.length !== 12 || rows.some(([ok], i) => !ok && i !== 5)) throw new Error('Incomplete exit check');
  const raw = rows.map(([, data]) => data);
  if (amount(raw[1]) === 0n) return 'empty';
  const bps = amount(raw[2]);
  if (amount(raw[1]) !== BigInt(id) || bps !== BigInt(details.bps)) return 'changed';
  if (!rows[5][0]) return 'failed';
  const [position, lower, upper, liquidity] = decode(positionTypes, raw[0]);
  const [next, lo, hi, remaining] = decode(positionTypes, raw[6]);
  const [terminated] = decode(['bool'], raw[9]);
  const full = bps === 10000n;
  const removed = liquidity * bps / 10000n;
  const vaultReceived = amount(raw[10]) - amount(raw[3]);
  const distributorReceived = amount(raw[11]) - amount(raw[4]);
  const reduced = position && next === position && lower === lo && upper === hi &&
    removed > 0n && remaining === liquidity - removed;
  const closed = !next && !remaining;
  const paid = vaultReceived > 0n && distributorReceived > 0n;
  const emptyClosure = full && !vaultReceived && !distributorReceived;
  if (raw[5] !== '0x' || amount(raw[7]) !== 0n || amount(raw[8]) !== 5n || terminated !== full ||
      !(full ? closed : reduced) || (!paid && !emptyClosure)) {
    throw new Error('Inconsistent exit simulation');
  }
  return { position, lower: Number(lower), upper: Number(upper), liquidity, vaultReceived, distributorReceived };
}

async function approvedExit({ call }, module) {
  const { id, bps } = module.exit;
  const candidate = entry(module, 'exit', { bps, external: module.external === true }, id);
  const [to, , data] = poolOperation(candidate);
  const result = evaluate(candidate, [true, await call(to, data)]);
  // Price protection, a partial exit cooldown or missing liquidity can block
  // execution even after the vote passed. Never bypass the Governor.
  if (result === 'failed') return;
  if (typeof result !== 'object' || result.position !== module.position) throw new Error('Exit changed');
  return entry(module, 'exit', { bps, ...result }, id);
}

export async function readPools(ctx) {
  const modules = await readPoolRegistry(ctx);
  const groups = await Promise.all(modules.map(async module => {
    if (module.exit) {
      const exit = await approvedExit(ctx, module);
      if (exit) return [exit];
    }
    return module.routine && module.position ? candidates(ctx, module) : [];
  }));
  return groups.flat();
}
