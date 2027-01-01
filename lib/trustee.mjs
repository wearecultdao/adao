import { getAddress } from '../vendor/abi.mjs';
import { aggregate, encode } from './multicall.mjs';
import { Revert, readMainnet } from './rpc.mjs';
import { discoverTrustees } from './trustee-access.mjs';
import { readPrices } from './trustee-prices.mjs';
import { readFees } from './trustee-fees.mjs';
import { trusteeReads, decodeTrusteeState, trusteeMethods, availableTrusteeMethods,
  prepareTrusteeCall, targetRange, rebalanceTiming } from './trustee-rules.mjs';

// Every instruction is a direct, zero-value eth_call from the authorized
// address. A multicall here would make the multicall contract the caller.
async function testCall(ctx, from, pool, data) {
  try {
    const raw = await ctx.call(pool, data, from);
    if (raw !== '0x') throw new Error('Unexpected pool response');
    return true;
  } catch (error) {
    if (error instanceof Revert) return false;
    throw error;
  }
}

async function poolRows(ctx, pool) {
  const rows = await aggregate(ctx.call, trusteeReads.map(([signature]) => [pool, false, encode(signature)]));
  if (!rows.every(([ok]) => ok)) throw new Error('Missing pool settings');
  return rows.map(([, raw]) => raw);
}

// Refresh display data without simulating trustee actions or changing a draft's baseline.
export async function readMarket(ctx, selected) {
  const settings = decodeTrusteeState(await poolRows(ctx, selected.pool));
  Object.assign(settings, rebalanceTiming(settings, ctx.timestamp));
  return withPrices(ctx, { state:'available', selected, settings });
}

async function readSelected(ctx, account, requested) {
  const access = await discoverTrustees(ctx, account);
  const selected = requested ? access.pools.find(p => p.pool === requested) : access.pools[0];
  if (!selected) return { ...access, state: 'unavailable' };
  const { pool } = selected;
  const [rows, upkeep, canRebalance] = await Promise.all([
    poolRows(ctx, pool),
    ctx.call(pool, encode('checkUpkeep(bytes)', '0x'), account),
    testCall(ctx, account, pool, encode('executeRebalance()'))
  ]);
  const settings = decodeTrusteeState(rows, upkeep);
  Object.assign(settings, rebalanceTiming(settings, ctx.timestamp));
  settings.canRebalance = canRebalance && settings.manualReady;
  settings.listed = selected.listed;
  const methods = availableTrusteeMethods(settings);
  return { ...access, state: 'available', selected, settings, methods };
}

async function withPrices(ctx, info) {
  if (info.state !== 'available') return info;
  const [prices,fees] = await Promise.all([
    readPrices(ctx, info.selected, info.settings.currentTick, info.settings),
    readFees(ctx, info.selected, info.settings)
  ]);
  return { ...info, prices, fees };
}

export async function poolSettings(address, pool, fetchImpl, { displayPrices = false } = {}) {
  const account = getAddress(address);
  const requested = pool == null ? undefined : getAddress(pool);
  const { block, info } = await readMainnet({
    info: async ctx => {
      const selected = await readSelected(ctx, account, requested);
      return displayPrices ? withPrices(ctx, selected) : selected;
    }
  }, fetchImpl);
  return { block, ...info };
}

export function poolInstruction(settings, method, args) {
  if (!Object.hasOwn(trusteeMethods, method) || !Array.isArray(args)) return { error: 'Choose a pool action.' };
  const request = prepareTrusteeCall(settings, method, args);
  if (request.error) return request;
  if (method === 'executeRebalance' || method === 'performUpkeep') {
    return { ...request, target: targetRange(settings) };
  }
  return request;
}

// Protect a review against a change to either the role or the configuration.
// Price movement matters for the chosen range, not for editing e.g. a timer.
function sameReview(info, expected, method, block) {
  if (block < expected.block || ['pool', 'slot', 'code', 'listed', 'token0', 'token1', 'bridge'].some(
    key => expected.selected[key] !== info.selected[key])) return false;
  const prior = expected.settings;
  const current = info.settings;
  const moving = ['currentTick', 'upkeepAction', 'canRebalance', 'hasIncoming', 'manualReady', 'rulesReady'];
  if (Object.keys(current).some(k => !moving.includes(k) && current[k] !== prior[k])) return false;
  if (method === 'executeRebalance' || method === 'performUpkeep') {
    const a = targetRange(prior), b = targetRange(current);
    return a.lower === b.lower && a.upper === b.upper && a.source === b.source &&
      current.hasIncoming === prior.hasIncoming && current.canRebalance === prior.canRebalance;
  }
  return true;
}

export async function simulatePool(address, pool, method, args = [], expected, fetchImpl) {
  const account = getAddress(address);
  const requested = getAddress(pool);
  const { block, result } = await readMainnet({ result: async ctx => {
    const info = await readSelected(ctx, account, requested);
    if (info.state !== 'available') return info;
    if (expected && !sameReview(info, expected, method, ctx.block)) {
      const fresh = 'prices' in expected ? await withPrices(ctx, info) : info;
      return { ...fresh, state: 'changed' };
    }
    if (!info.methods.includes(method)) return { ...info, state: 'unavailable' };
    const action = poolInstruction(info.settings, method, args);
    if (action.error) return { ...info, state: 'invalid', error: action.error };
    // The exact manual rebalance already ran above at this pinned block.
    const ok = method === 'executeRebalance' ? info.settings.canRebalance :
      await testCall(ctx, account, requested, action.data);
    return { ...info, action, state: ok ? 'simulated' : 'reverted' };
  } }, fetchImpl);
  return { block, ...result };
}
