import { getAddress, keccak256 } from '../vendor/abi.mjs';
import { aggregate, decode, encode } from './multicall.mjs';
import { distributor } from './legacy.mjs';
import { governor as poolGovernor, vault, registry, launch, runtimeHash } from './deployment.mjs';

export { poolGovernor, registry, launch };
const weth = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
const factory = '0x1F98431c8aD98523631AE4a59f267346ea31F984';
const ena = '0x57e114B691Db790C35207b2e685D4A43181e6061';
const symbols = new Map([
  [weth, 'WETH'], [ena, 'ENA'],
  ['0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599', 'WBTC'],
  ['0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 'USDC'],
  ['0xdAC17F958D2ee523a2206206994597C13D831ec7', 'USDT']
]);
const short = value => value.slice(0, 6) + '…' + value.slice(-4);
const symbol = token => symbols.get(token) ?? short(token);
const read = (to, signature, ...args) => [to, false, encode(signature, ...args)];
const governor = (...args) => read(poolGovernor, ...args);
const uint = raw => decode(['uint256'], raw)[0];
const address = raw => decode(['address'], raw)[0];
const flag = raw => decode(['bool'], raw)[0];
function check(ok) {
  if (!ok) throw new Error('Incomplete pool registry check');
}

async function views(call, inputs) {
  const rows = await aggregate(call, inputs);
  check(rows.every(([ok]) => ok));
  return rows.map(([, raw]) => raw);
}

// A successful full exit removes its module from the funding registry before
// execution. An approved exit can also target a previously delisted module.
// Recover those addresses from the Governor, including non-launch pools.
async function approvedExits(call, count) {
  const exits = new Map();
  for (let start = 1; start <= count; start += 80) {
    const ids = Array.from({ length: Math.min(80, count - start + 1) }, (_, i) => start + i);
    const types = await views(call, ids.map(id => governor('actionOf(uint256)', id)));
    const candidates = ids.filter((_, i) => {
      const [action] = decode(['uint8'], types[i]);
      check(action <= 6n);
      return action === 3n; // PoolExit
    });
    if (!candidates.length) continue;
    const states = await views(call, candidates.map(id => governor('state(uint256)', id)));
    const approved = candidates.filter((_, i) => {
      const [state] = decode(['uint8'], states[i]);
      check(state <= 8n);
      return state === 3n; // Approved, even if finalization is still due
    });
    if (!approved.length) continue;
    const records = await views(call, approved.flatMap(id => [
      governor('proposals(uint256)', id), governor('exitBps(uint256)', id)
    ]));
    approved.forEach((id, i) => {
      const [, , , pool] = decode(['address','uint64','uint64','address','uint96','bytes32',
        'bytes32','uint256','uint256','uint256','uint8'], records[2 * i]);
      const bps = Number(uint(records[2 * i + 1]));
      check(BigInt(pool) !== 0n && !exits.has(pool) && ((bps > 0 && bps <= 1000) || bps === 10000));
      exits.set(pool, { id, bps });
    });
  }
  return exits;
}

export async function registrySnapshot({ call }) {
  const [bound, owner, list, proposals, a, b] = await views(call, [
    governor('registry()'), read(registry, 'governor()'), read(registry, 'modules()'),
    governor('proposalCount()'), governor('initialModules(uint256)', 0), governor('initialModules(uint256)', 1)
  ]);
  check(address(bound) === registry && address(owner) === poolGovernor);
  check(address(a) === launch[0] && address(b) === launch[1]);
  const [members] = decode(['address[]'], list);
  check(members.length <= 10 && members.every((m, i) => BigInt(m) > (i ? BigInt(members[i - 1]) : 0n)));
  const count = Number(uint(proposals));
  check(Number.isSafeInteger(count));
  return { members, count };
}

// Only the Governor or registry supplies these values. An arbitrary external
// strategy cannot opt itself into the launch manager's maintenance methods.
export async function moduleStatus({ call }, pools) {
  const rows = await views(call, pools.flatMap(pool => [
    read(registry, 'enabled(address)', pool), governor('retired(address)', pool),
    governor('pendingExit(address)', pool), governor('nextPartialExitAt(address)', pool),
    governor('listedCode(address)', pool), read(registry, 'approvedCode(address)', pool),
    read(registry, 'managed(address)', pool)
  ]));
  return pools.map((pool, i) => {
    const [enabled, retired, pending, next, listed, approved, managed] = rows.slice(7*i, 7*i+7);
    const listedCode = decode(['bytes32'], listed)[0];
    const registered = !!uint(approved);
    check(!registered || uint(listed) === uint(approved));
    check(!flag(enabled) || registered);
    if (launch.includes(pool)) check(listedCode === (pool === launch[0] ? runtimeHash.moduleA : runtimeHash.moduleB));
    return { pool, registered, enabled: flag(enabled), retired: flag(retired), pending: uint(pending),
      nextPartialExitAt: uint(next), listedCode, managed: flag(managed) };
  });
}

// A managed module only promises governance hooks. Limit the V3 editor and
// direct upkeep calls to the deployed CultPoolModule implementation. These
// byte offsets are the variable immutable references reported by solc 0.8.39
// for the launch build. Governor and vault literals remain part of the hash.
// A different implementation can still be nominated, voted on and exited.
const immutableWords = {
  token0: [4518,8668,12195,18649,18805], token1: [2771,4566,12280,18607,18846],
  market: [1863,4333,8282,11597,11818,15054,20339], fee: [4610,8813,20293],
  spacing: [1327,2841,3114,11273,18230,21995,22414], category: [1710],
  bridge: [2225,10077,12514,15836,17606], payoutFirst: [12454],
  wethFirst: [14890,17677], minimum0: [10338], minimum1: [10285]
};
const managerHash = '0xc4a2cff7f9ca32e6f6885f780101059967930cf8d83bcf60f323ea2f268b2776';
const asAddress = n => getAddress('0x' + n.toString(16).padStart(40, '0'));
const minimum = token => ({
  WETH: 10n**12n, ENA: 10n**16n, WBTC: 10n, USDC: 1000n, USDT: 1000n
})[symbols.get(asAddress(token))] ?? 1n;

function managerParameters(code) {
  if (code.length !== 2 + 22972 * 2) return;
  let normalized = code;
  const params = {};
  for (const [field, offsets] of Object.entries(immutableWords)) {
    for (const offset of offsets) {
      const start = 2 + 2 * offset;
      const word = BigInt('0x' + code.slice(start, start + 64));
      if (field in params && params[field] !== word) return;
      params[field] = word;
      normalized = normalized.slice(0, start) + '0'.repeat(64) + normalized.slice(start + 64);
    }
  }
  if (keccak256(normalized) !== managerHash) return;
  if (params.token0 <= 0n || params.token0 >= params.token1 || params.token1 >= 2n**160n ||
      !params.market || params.market >= 2n**160n || params.bridge >= 2n**160n ||
      params.fee >= 1000000n || !params.spacing || params.spacing > 887272n ||
      ![1n, 2n].includes(params.category) || params.minimum0 !== minimum(params.token0) ||
      params.minimum1 !== minimum(params.token1)) return;
  return params;
}

async function validRoute(call, params) {
  const { token0, token1, bridge, market, fee, spacing, payoutFirst, wethFirst } = params;
  const fromFactory = (a, b, price) => read(factory, 'getPool(address,address,uint24)', asAddress(a), asAddress(b), price);
  const checks = [fromFactory(token0, token1, fee), read(asAddress(market), 'tickSpacing()')];
  const direct = [token0, token1].includes(BigInt(weth));
  if (direct === !!bridge) return false;
  if (bridge) {
    checks.push(...['token0()', 'token1()', 'fee()'].map(sig => read(asAddress(bridge), sig)));
  }
  const [pool, ticks, left, right, tier] = await views(call, checks);
  if (address(pool) !== asAddress(market) || decode(['int24'], ticks)[0] !== spacing) return false;
  if (direct) return !wethFirst && payoutFirst === BigInt(token0 === BigInt(weth));
  const a = address(left), b = address(right);
  if (![a, b].includes(weth) || wethFirst !== BigInt(a === weth)) return false;
  const payout = BigInt(a === weth ? b : a);
  if (![token0, token1].includes(payout) || payoutFirst !== BigInt(payout === token0)) return false;
  const [actual] = await views(call, [fromFactory(BigInt(a), BigInt(b), uint(tier))]);
  return address(actual) === asAddress(bridge);
}

export async function supportedPool(ctx, status) {
  const { pool, managed, listedCode, enabled, registered } = status;
  const initial = launch.indexOf(pool);
  if (!managed || !BigInt(listedCode) || (registered && !enabled)) return;
  // enabled() already checks the registry's runtime hash. Check delisted
  // modules against the Governor's permanent record as well.
  let params;
  if (initial === -1 || !enabled) {
    const code = await ctx.code(pool);
    if (keccak256(code) !== listedCode) return;
    params = managerParameters(code);
    if (!params || !await validRoute(ctx.call, params)) return;
  }
  const [owner, destination, staking, left, right, route, terminated, nft, first, second] =
    await views(ctx.call, ['owner()', 'vault()', 'stakingDestination()', 'token0()', 'token1()', 'bridge()',
      'terminated()', 'positionTokenId()', 'trustee()', 'secondTrustee()'].map(sig => read(pool, sig)));
  const token0 = address(left), token1 = address(right), bridge = address(route);
  check(address(owner) === poolGovernor && address(destination) === vault && address(staking) === distributor);
  if (params) check(BigInt(token0) === params.token0 && BigInt(token1) === params.token1 && BigInt(bridge) === params.bridge);
  if (initial !== -1) check(token0 === ena && token1 === weth && !BigInt(bridge));
  const trustees = [address(first), address(second)];
  check(!BigInt(trustees[0]) || trustees[0] !== trustees[1]);
  return { pool, token0, token1, bridge, trustees, position: uint(nft), terminated: flag(terminated),
    label: ['A','B'][initial] ?? short(pool), pair: symbol(token0) + '/' + symbol(token1) };
}

export async function assertSupportedPool(ctx, pool) {
  const [status] = await moduleStatus(ctx, [pool]);
  const info = !status.retired && await supportedPool(ctx, status);
  check(info && !info.terminated);
}

export async function readPoolRegistry(ctx) {
  const { members, count } = await registrySnapshot(ctx);
  const exits = await approvedExits(ctx.call, count);
  const pools = [...new Set([...launch, ...members, ...exits.keys()])];
  const status = await moduleStatus(ctx, pools);
  const modules = await Promise.all(status.map(async state => {
    const { pool, pending, enabled, registered, retired, nextPartialExitAt } = state;
    check(registered === members.includes(pool));
    let exit = exits.get(pool);
    check(pending <= count && (!exit || pending === BigInt(exit.id)));
    if (exit && exit.bps !== 10000 && BigInt(ctx.timestamp) < nextPartialExitAt) exit = undefined;
    const routine = enabled && !retired;
    if (!routine && !exit) return;
    const details = await supportedPool(ctx, state);
    if (!details) {
      if (launch.includes(pool)) throw new Error('Launch pool verification failed');
      if (exit) return { pool, label: short(pool), pair: 'External module', external: true, exit, routine: false };
      return;
    }
    if (details.terminated || (!details.position && !exit)) return;
    return { ...details, exit, routine };
  }));
  return modules.filter(Boolean);
}
