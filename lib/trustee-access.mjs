import { getAddress } from '../vendor/abi.mjs';
import { decode, encode, multicall } from './multicall.mjs';
import { registrySnapshot, moduleStatus, supportedPool } from './pool-registry.mjs';
import { managedPools } from './proposer.mjs';
import { readMainnet } from './rpc.mjs';

// An independent deployment alone gives no control through this interface.
// Include a previously approved pool after delisting, until it is retired.
// Check each manager's own two seats, never a Safe signer or nomination role.
export async function discoverTrustees(ctx, address) {
  const account = getAddress(address);
  const pools = [];
  if (!BigInt(account)) return { pools, eth: undefined };
  const { members, count } = await registrySnapshot(ctx);
  const history = await managedPools(ctx, count, members);
  for (let i = 0; i < history.length; i += 10) {
    const status = await moduleStatus(ctx, history.slice(i, i + 10));
    const assigned = await Promise.all(status.map(async state => {
      if (state.retired || state.registered !== members.includes(state.pool)) return;
      const info = await supportedPool(ctx, state);
      if (!info || info.terminated) return;
      const slot = info.trustees.indexOf(account);
      if (slot < 0) return;
      const { pool, label, pair, token0, token1, bridge } = info;
      return { pool, label, pair, slot, token0, token1, bridge, listed: state.enabled, code: state.listedCode };
    }));
    pools.push(...assigned.filter(Boolean));
  }
  let eth;
  if (pools.length) {
    try {
      [eth] = decode(['uint256'], await ctx.call(multicall, encode('getEthBalance(address)', account)));
    } catch {
      // A missing gas balance says nothing about either seat or the wallet's funds.
    }
  }
  return { pools, eth };
}

export async function trusteeAccess(address, fetchImpl, market) {
  const checks = { access: ctx => discoverTrustees(ctx, address) };
  if (market) checks.market = market;
  const { block, access, market:quote } = await readMainnet(checks, fetchImpl);
  if (!access) throw new Error('Pool access unavailable');
  return { block, ...access, ...(market && {quote}) };
}
