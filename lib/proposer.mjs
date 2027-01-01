import { getAddress, keccak256 } from '../vendor/abi.mjs';
import { aggregate, decode, encode } from './multicall.mjs';
import { readMainnet, Revert } from './rpc.mjs';
import { governor, vault, treasury, delegatee, launch, registry } from './deployment.mjs';
import { distributor as dcult } from './legacy.mjs';

const zero = '0x' + '0'.repeat(40);
// _validAddress, _reserved and Treasury.isSwapComponent.
const reserved = new Set([governor, registry, vault, dcult, treasury, delegatee,
  '0xf0f9D895aCa5c8678f706FB8216fa22957685A13', '0x5281E311734869C64ca60eF047fd87759397EFe6',
  '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', '0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D']);
const intervals = [15, 30, 60].map(days => days * 86400);
const proposal = ['address','uint64','uint64','address','uint96','bytes32','bytes32','uint256','uint256','uint256','uint8'];
const position = ['uint256','int24','int24','uint128'];
const gov = (...args) => [governor, ...args];
function check(ok) {
  if (!ok) throw new Error('Proposal eligibility could not be verified');
}
function number(value) {
  check(Number.isSafeInteger(Number(value)));
  return Number(value);
}

async function views(ctx, inputs) {
  const rows = await aggregate(ctx.call, inputs.map(([to, name, , ...args]) => [to, false, encode(name, ...args)]));
  return rows.map(([ok, raw], i) => {
    check(ok);
    const type = inputs[i][2] ?? 'uint256';
    return Array.isArray(type) ? decode(type, raw) : decode([type], raw)[0];
  });
}

// The current registry alone loses delisted modules. Only an applied listing
// grants management rights. A deployed candidate or rejected nomination does not.
export async function managedPools(ctx, count, members) {
  const pools = new Set([...launch, ...members]);
  for (let start = 1; start <= count; start += 80) {
    const ids = Array.from({ length: Math.min(80, count - start + 1) }, (_, i) => start + i);
    const actions = await views(ctx, ids.map(id => gov('actionOf(uint256)', 'uint8', id)));
    check(actions.every(action => action <= 6n));
    const nominations = ids.filter((_, i) => actions[i] === 0n);
    if (!nominations.length) continue;
    const records = await views(ctx, nominations.map(id => gov('proposals(uint256)', proposal, id)));
    for (const record of records) {
      check(record[3] !== zero && record[10] <= 8n);
      if (record[10] === 5n) pools.add(record[3]);
    }
  }
  return [...pools];
}

function slots(base, first, second) {
  return [first, second].map((previous, slot) => ({ ...base,
    trustee: { slot, previous, other: slot ? first : second } }));
}

// Match the Governor as the caller for addresses with caller-dependent
// views. A malformed declaration is different from an RPC failure.
async function declaration(ctx, recipient, signature) {
  let raw;
  try { raw = await ctx.call(recipient, encode(signature), governor); }
  catch (error) {
    if (error instanceof Revert) return;
    throw error;
  }
  try { return decode(['address'], raw)[0]; } catch { return; }
}

export async function moduleDeclarations(ctx, recipient) {
  const [code, [managed, category], owner, target, stakingDestination] = await Promise.all([
    ctx.code(recipient),
    views(ctx, [[registry, 'managed(address)', 'bool', recipient],
      [registry, 'candidateCategory(address)', 'uint8', recipient]]),
    declaration(ctx, recipient, 'owner()'), declaration(ctx, recipient, 'vault()'),
    declaration(ctx, recipient, 'stakingDestination()')
  ]);
  check(category <= 2n);
  const compatible = owner === governor && target === vault && stakingDestination === dcult;
  return { moduleCode: code === '0x' ? '0x' + '0'.repeat(64) : keccak256(code), managed,
    category: Number(category), owner, vault: target, stakingDestination, compatible };
}

function unavailable(reason) {
  return { state: 'unavailable', reason };
}

// Check an address before the round opens as well as on the actual draft.
// A successful read describes only the module's declared interfaces.
async function inspectModule(ctx, recipient) {
  if (recipient === zero || reserved.has(recipient)) return unavailable('Choose an unreserved module address.');
  const [previous, approved, retired] = await views(ctx, [
    gov('listedCode(address)', 'bytes32', recipient), [registry, 'approvedCode(address)', 'bytes32', recipient],
    gov('retired(address)', 'bool', recipient)
  ]);
  if (retired) return unavailable('This module has been permanently retired.');
  if (BigInt(approved)) return unavailable('This module is already listed.');
  const info = await moduleDeclarations(ctx, recipient);
  if (!BigInt(info.moduleCode)) return unavailable('No contract is deployed at this address.');
  if (BigInt(previous) && previous !== info.moduleCode) return unavailable('The module code changed since its last listing.');
  if (!info.compatible) return unavailable('Check the module’s owner, vault and staking destination for this DAO.');
  if (!info.managed) return unavailable('The module does not pass the registry’s trustee and withdrawal checks.');
  if (!info.category) return unavailable('The registry could not confirm the module’s funding category.');
  return { state: 'compatible', recipient, ...info };
}

export async function checkModule(address, recipient, fetchImpl) {
  const wallet = getAddress(address);
  const module = getAddress(recipient);
  const { block, result } = await readMainnet({ result: async ctx => {
    const [allowed] = await views(ctx, [gov('isNominationTrustee(address)', 'bool', wallet)]);
    if (!allowed || wallet === zero) return unavailable('Only a nomination trustee can check a new module here.');
    return inspectModule(ctx, module);
  } }, fetchImpl);
  return { block, ...result };
}

// A listed module can stop responding. Keep delisting available for holders
// even if it loses its code or no longer exposes trustee or exit views.
async function moduleOptions(ctx, options, holder, listing, members, recipient, row) {
  const [code, retired, approved, exit, change, nextPartial] = row;
  const listed = members.includes(recipient);
  check(listed === Boolean(BigInt(approved)) && (!listed || approved === code));
  if (retired || (!holder && listed)) return [];
  const label = ['A', 'B'][launch.indexOf(recipient)] ?? recipient.slice(0, 6) + '…' + recipient.slice(-4);
  const base = { recipient, label, listed };
  const items = holder && listed ? [{ ...base, action: 1 }] : [];
  try {
    const info = await moduleDeclarations(ctx, recipient);
    if (!BigInt(code) || info.moduleCode !== code || !info.compatible) return items;
    if (listing && !listed && info.managed && info.category) items.push({ ...base, action: 0 });
    if (!holder) return items;
    // An existing listing needs matching code and destinations for an exit.
    // Only new nominations must also pass the current registry interface test.
    const details = { ...base, moduleCode: code };
    if (!exit) items.push({ ...details, action: 3, exitBps: 10000 });
    if (exit && change) return items;
    const rows = await aggregate(ctx.call, ['trustee()', 'secondTrustee()', 'activeUnits()', 'getPosition()']
      .map(name => [recipient, true, encode(name)]));
    function optional(index, types) {
      if (!rows[index][0]) return;
      try { return decode(types, rows[index][1]); } catch { return; }
    }
    const first = optional(0, ['address'])?.[0], second = optional(1, ['address'])?.[0];
    // Use V3 liquidity only if the activeUnits call reverted. Zero is a
    // real result. An approved partial exit observes its cooldown at execution.
    const units = rows[2][0] ? optional(2, ['uint256'])?.[0] : optional(3, position)?.[3];
    if (!exit && units >= 10n) items.splice(items.length - 1, 0, {
      ...details, action: 3, exitBps: 1000, minBps: Number((10000n + units - 1n) / units),
      nextPartialExitAt: number(nextPartial)
    });
    if (!change && first && second && (first !== second || first === zero)) {
      items.push(...slots({ ...details, action: 4 }, first, second));
    }
  } catch {
    options.missingModules.push(recipient);
  }
  return items;
}

async function poolOptions(ctx, options, holder, listing, members) {
  const pools = await managedPools(ctx, options.count, members);
  const items = [];
  const calls = pool => [
    gov('listedCode(address)', 'bytes32', pool), gov('retired(address)', 'bool', pool),
    [registry, 'approvedCode(address)', 'bytes32', pool], gov('pendingExit(address)', 'uint256', pool),
    gov('pendingTrusteeChange(address)', 'uint256', pool), gov('nextPartialExitAt(address)', 'uint256', pool)
  ];
  for (let start = 0; start < pools.length; start += 4) {
    const group = pools.slice(start, start + 4);
    const rows = await views(ctx, group.flatMap(calls));
    const byPool = await Promise.all(group.map((recipient, i) =>
      moduleOptions(ctx, options, holder, listing, members, recipient, rows.slice(6 * i, 6 * i + 6))));
    items.push(...byPool.flat());
  }
  return items;
}

async function discover(ctx, voter) {
  const [due, token, target, list, initial, minimum, current, firstSeat, secondSeat, count, first, last,
    opens, closes, cooldown] = await views(ctx, [
    gov('needsFinalization()', 'bool'), gov('DCULT()', 'address'), gov('vault()', 'address'), gov('registry()', 'address'), gov('initialModuleCount()'),
    gov('MIN_PROPOSER_STAKE()'), [dcult, 'balanceOf(address)', 'uint256', voter],
    gov('nominationTrustee()', 'address'), gov('secondNominationTrustee()', 'address'),
    gov('proposalCount()'), gov('firstInRound()'), gov('lastInRound()'),
    gov('moduleOpensAt()'), gov('roundClosesAt()'), gov('ROUND_COOLDOWN()')
  ]);
  check(token === dcult && target === vault && list === registry && initial === 2n);
  check(minimum === 100000000n * 10n ** 18n && cooldown === 2592000n);
  check(first <= last && last <= count && !!first === !!last && !!first === !!closes);
  const nomination = voter !== zero && [firstSeat, secondSeat].includes(voter);
  const holder = voter !== zero && voter !== vault && current >= minimum;
  const options = { count: number(count), current, minimum, nomination, slot: 0,
    opensAt: number(opens), closesAt: number(closes), items: [], missingModules: [],
    nextNoticeAt: closes ? number(closes + cooldown) : 0, timestamp: ctx.timestamp };
  // Admission would apply all outstanding decisions, including seat changes.
  // Check compatibility with the current seat, then re-read after finalization.
  if (due) return { ...options, needsFinalization: true };
  let intervalPending = false;
  if (!first || ctx.timestamp >= closes + cooldown) {
    if (opens && ctx.timestamp >= opens) options.slot = 1;
  } else if (first === last && ctx.timestamp < closes) {
    const [record, action] = await views(ctx, [
      gov('proposals(uint256)', proposal, first), gov('actionOf(uint256)', 'uint8', first)
    ]);
    // A canceled lone nomination leaves its original deadline in place.
    check(record[2] === closes && action <= 6n && action !== 2n);
    if (record[0] !== voter) options.slot = 2;
    intervalPending = action === 6n;
  }
  if (!options.slot || (!nomination && !holder)) return options;
  const [members, pending, interval, nextChange] = await views(ctx, [
    [registry, 'modules()', 'address[]'], gov('pendingTrusteeChange(address)', 'uint256', zero),
    gov('reinvestmentInterval()'), gov('nextIntervalChangeAt()')
  ]);
  check(members.length <= 10 && members.every((m, i) => BigInt(m) > (i ? BigInt(members[i - 1]) : 0n)));
  options.full = members.length === 10;
  const listing = nomination && !options.full;
  if (!listing && !holder) return options;
  if (listing) options.items.push({ action: 0, recipient: '' });
  options.items.push(...await poolOptions(ctx, options, holder, listing, members));
  if (holder && !pending) options.items.push(...slots({ action: 5, recipient: zero }, firstSeat, secondSeat));
  const currentInterval = number(interval);
  check(intervals.includes(currentInterval));
  if (holder && !intervalPending && ctx.timestamp >= nextChange) {
    for (const value of intervals) if (value !== currentInterval) {
      options.items.push({ action: 6, recipient: zero, interval: value, currentInterval });
    }
  }
  return options;
}

export async function proposalOptions(address, fetchImpl) {
  const voter = getAddress(address);
  const { block, options } = await readMainnet({ options: ctx => discover(ctx, voter) }, fetchImpl);
  return { block, ...options };
}

function prepare(items, draft) {
  const { action, exitBps, interval, trustee, description = '' } = draft;
  const recipient = getAddress(draft.recipient);
  if (typeof description !== 'string') return;
  let item = items.find(e => e.action === action && e.recipient === recipient &&
    e.trustee?.slot === trustee?.slot && e.interval === interval &&
    (e.minBps ? Number.isInteger(exitBps) && exitBps >= e.minBps && exitBps <= 1000 : e.exitBps === exitBps));
  // An explicit relisting must never fall back to the custom candidate form.
  if (!item && action === 0 && !launch.includes(recipient) && !items.some(e => e.recipient === recipient)) {
    item = items.find(e => e.action === 0 && e.recipient === '');
  }
  if (!item || Object.keys(draft).some(key => key !== 'description' && !Object.hasOwn(item, key))) return;
  if (['label', 'listed', 'key', 'currentInterval', 'moduleCode', 'nextPartialExitAt'].some(k => draft[k] !== undefined && item[k] !== draft[k])) return;
  const result = { ...item, recipient, description };
  const call = (signature, ...args) => ({ draft: result, method: signature.split('(')[0],
    data: encode(signature, ...args, description) });
  if (action === 0 || action === 1) {
    if (recipient === zero || reserved.has(recipient)) return;
    return call('proposeModuleChange(address,bool,string)', recipient, action === 0);
  }
  if (action === 3) {
    result.exitBps = exitBps;
    return call('proposeExit(address,uint256,string)', recipient, exitBps);
  }
  if (action === 6) {
    return call('proposeReinvestmentInterval(uint256,string)', interval);
  }
  const { slot, previous, other } = item.trustee;
  const next = getAddress(trustee.next);
  if (previous !== getAddress(trustee.previous) || other !== getAddress(trustee.other) || next === previous ||
      (next !== zero && (next === other || next === recipient || reserved.has(next)))) return;
  result.trustee = { ...item.trustee, next };
  return call('proposeTrusteeSlot(address,uint8,address,string)', recipient, slot, next);
}

export function prepareProposal(items, draft) {
  try { return prepare(items, draft); } catch { return; }
}

export async function simulateProposal(address, draft, fetchImpl) {
  const voter = getAddress(address);
  const { block, result } = await readMainnet({ result: async ctx => {
    const { items, count } = await discover(ctx, voter);
    const request = prepareProposal(items, draft);
    if (!request) return;
    if (request.draft.action === 0) {
      const info = await inspectModule(ctx, request.draft.recipient);
      if (info.state !== 'compatible') return info;
      const { category, moduleCode, managed } = info;
      Object.assign(request.draft, { category, moduleCode, managed });
    }
    // The Governor verifies the live code hash and category of a candidate,
    // recipient restrictions, proposer permissions and the exact round slot.
    try {
      const [id] = decode(['uint256'], await ctx.call(governor, request.data, voter));
      check(id === BigInt(count) + 1n);
      return { state: 'simulated', id: number(id), ...request };
    } catch (error) {
      if (!(error instanceof Revert)) throw error;
    }
  } }, fetchImpl);
  return result ? { block, ...result } : { block, state: 'unavailable' };
}

// The call payload contains only the address and description. Ensure the
// declarations and code reviewed by the nominator still match that address.
export function sameProposal(reviewed, next) {
  return next.state === 'simulated' && reviewed.state === 'simulated' &&
    next.id === reviewed.id && next.data === reviewed.data &&
    ['category', 'managed', 'moduleCode', 'nextPartialExitAt'].every(k => next.draft[k] === reviewed.draft[k]);
}
