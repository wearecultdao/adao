import { readMainnet } from './rpc.mjs';
import { checkStake, checkHarvest, vaultActions } from './vault.mjs';
import { readLegacy, afterStake } from './legacy.mjs';
import { readPools } from './pools.mjs';
import { readTreasury } from './treasury.mjs';
import { readRound } from './round.mjs';

export function readMaintenance(fetchImpl) {
  // Share the deposit check only within a single provider's pinned snapshot.
  const deposits = new WeakMap();
  function stake(ctx) {
    if (!deposits.has(ctx)) deposits.set(ctx, checkStake(ctx));
    return deposits.get(ctx);
  }
  return readMainnet({
    stake, harvest: checkHarvest, legacy: readLegacy, pools: readPools, treasury: readTreasury, round: readRound,
    rights: async ctx => {
      const result = await stake(ctx);
      if (result.state === 'available') return afterStake(ctx, result);
    }
  }, fetchImpl);
}

export function maintenanceEntries(data) {
  const entries = vaultActions(data);
  const stake = entries.find(entry => entry.kind === 'stake');
  if (stake && data.rights && data.legacy) {
    stake.weight = data.rights.weight;
    // Prefer a request already possible on its own. Otherwise the new one
    // depends on staking and belongs immediately after that call.
    if (data.rights.request && !data.legacy.some(entry => entry.kind === 'request')) {
      entries.push(data.rights.request);
    }
  }
  // Both announceModuleRound and executeExit would silently finalize every
  // due decision. Show those decisions first, then read the new state. A
  // missing price/snapshot proof only arises after the finalization check.
  const decision = data.treasury?.find(entry => entry.action === 'finalize');
  const wait = decision || (data.missing?.includes('treasury') && !data.missingProofs?.includes('treasury'));
  const round = (data.round ?? []).filter(entry => !wait || entry.action !== 'notice');
  const pools = (data.pools ?? []).filter(entry => {
    if (entry.action === 'exit') return !wait;
    // Keep independent maintenance available. A delisting or withdrawal
    // changes this module's next step. A handover can leave it unstaffed.
    return !decision?.outcomes?.some(({ recipient, action, status }) =>
      recipient?.toLowerCase() === entry.pool.toLowerCase() && (
        (action === 1 && status === 'applied') || (action === 3 && status === 'approved') ||
        (action === 4 && status === 'applied' && entry.action === 'rebalance')
      ));
  });
  return entries.concat(data.legacy ?? [], data.treasury ?? [], round, pools);
}

// Re-discover the action on a fresh pinned head. Timestamps, permissions,
// voting power, payment terms and economic effects must still match.
// A proof can be refreshed, but the wallet always receives the reviewed bytes.
export function sameMaintenance(original, current) {
  const normalize = entry => JSON.stringify(entry, (key, v) =>
    key === 'block' || key === 'witness' ? undefined : typeof v === 'bigint' ? v.toString() : v);
  return !original.fork && !current.fork && !original.afterStake && !current.afterStake &&
    normalize(original) === normalize(current);
}
