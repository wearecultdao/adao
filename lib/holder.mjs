import { aggregateCall, decode, encode } from './multicall.mjs';
import { vault } from './vault.mjs';
import { distributor as pool } from './legacy.mjs';

const cult = '0xf0f9D895aCa5c8678f706FB8216fa22957685A13';
const uint = data => decode(['uint256'], data)[0];
const bool = data => decode(['bool'], data)[0];

// Pool zero. Keep personal principal separate from the permanent Community Vault.
function snapshot(address) {
  if (!/^0x[0-9a-f]{40}$/i.test(address) || !BigInt(address) ||
      address.toLowerCase() === vault.toLowerCase()) throw new Error('Invalid personal account');
  const read = (token, method, ...args) => [token, true, encode(method, ...args)];
  return aggregateCall([
    read(cult, 'balanceOf(address)', address),
    read(pool, 'balanceOf(address)', address),
    read(pool, 'userInfo(uint256,address)', 0, address),
    read(pool, 'pendingCULT(uint256,address)', 0, address),
    read(cult, 'allowance(address,address)', address, pool),
    read(cult, 'decimals()'), read(pool, 'decimals()'),
    read(cult, 'whitelistedAddress(address)', pool),
    read(cult, 'whitelistedAddress(address)', address),
    read(cult, 'tax()')
  ]);
}

function holder(raw, block) {
  const [rows] = decode(['tuple(bool,bytes)[]'], raw);
  if (rows.length !== 10 || rows.some(([ok]) => !ok)) throw new Error('Incomplete staking check');
  const data = rows.map(([, value]) => value);
  if (uint(data[5]) !== 18n || uint(data[6]) !== 18n) throw new Error('Unexpected staking units');
  const dcult = uint(data[1]);
  const [staked] = decode(['uint256', 'uint256', 'uint256'], data[2]);
  const poolExempt = bool(data[7]), accountExempt = bool(data[8]), tax = uint(data[9]);
  const taxable = !poolExempt && !accountExempt && tax > 0n;
  return {
    block, balance: uint(data[0]), staked, dcult, available: staked < dcult ? staked : dcult,
    pending: uint(data[3]), allowance: uint(data[4]), taxable
  };
}

export async function readHolder({ call, block }, address) {
  const { to, data } = snapshot(address);
  return holder(await call(to, data), block);
}

function reverted(row) {
  if (row.status === '0x0' && row.error?.code === 3) return true;
  if (row.status !== '0x1' || row.error) throw new Error('Incomplete action simulation');
  return false;
}

export async function simulateHolder(ctx, address, action, amount = 0n) {
  if (!['stake', 'unstake', 'claim'].includes(action) ||
      typeof amount !== 'bigint' || amount >= 2n ** 256n ||
      (action === 'claim' ? amount !== 0n : amount <= 0n)) throw new Error('Invalid staking request');

  const before = await readHolder(ctx, address);
  const approval = action === 'stake' && before.allowance < amount ? amount : 0n;
  const base = { block: ctx.block, action, amount, approval, before };
  const blocked = reason => ({ ...base, state: 'blocked', reason });
  if (action === 'stake' && amount > before.balance) return blocked('balance');
  if (approval === 2n ** 256n - 1n) return blocked('approval');
  if (action === 'unstake' && amount > before.available) return blocked('stake');
  if (before.taxable) return blocked('tax');

  // Only views go through Multicall. The pool must see the account as msg.sender.
  // Rehearse all steps in one temporary block, with no state overrides.
  const calls = [];
  const add = (to, method, ...args) => calls.push({ from: address, to, data: encode(method, ...args) });
  // Never replace one non-zero allowance with another in a single approval.
  const reset = approval > 0n && before.allowance > 0n;
  if (reset) add(cult, 'approve(address,uint256)', pool, 0n);
  if (approval) add(cult, 'approve(address,uint256)', pool, approval);
  // The simulated block may have newly accrued rewards since the pinned read.
  add(pool, 'pendingCULT(uint256,address)', 0, address);
  if (action === 'claim') add(pool, 'claimCULT(uint256)', 0);
  else add(pool, action === 'stake' ? 'deposit(uint256,uint256)' : 'withdraw(uint256,uint256)', 0, amount);
  calls.push({ from: address, ...snapshot(address) });
  const [simulation] = await ctx.simulateBlocks([{ calls }]);
  const rows = simulation.calls;
  if (rows.length !== calls.length || Number(simulation.number) !== ctx.block + 1) {
    throw new Error('Incomplete staking simulation');
  }
  for (const row of rows.slice(0, -3)) {
    if (reverted(row) || !bool(row.returnData)) return blocked('approval');
  }
  if (reverted(rows.at(-3))) throw new Error('Reward check unavailable');
  const due = uint(rows.at(-3).returnData);
  if (reverted(rows.at(-2))) return blocked('reverted');
  if (rows.at(-2).returnData !== '0x' || reverted(rows.at(-1))) throw new Error('Invalid pool result');
  const after = holder(rows.at(-1).returnData, ctx.block + 1);
  const delta = action === 'unstake' ? -amount : amount;
  const rewards = after.balance - before.balance + delta;
  const allowance = approval || before.allowance;
  const spent = action === 'stake' ? amount : 0n;
  const unlimited = allowance === 2n ** 256n - 1n && after.allowance === allowance;
  if (after.staked !== before.staked + delta || after.dcult !== before.dcult + delta ||
      rewards !== due || (!unlimited && after.allowance !== allowance - spent)) {
    throw new Error('Inconsistent staking result');
  }
  const state = action === 'claim' && rewards === 0n ? 'empty' : 'available';
  // Expose only the first pending write, exactly as simulated. The remaining
  // stages require a fresh on-chain read, a new preview and a separate review.
  const step = reset ? 'reset' : approval ? 'approve' : action;
  const { to, data } = calls[approval ? 0 : calls.length - 2];
  const next = state === 'available' ? { step, to, data } : undefined;
  return { ...base, state, after, rewards, next };
}

export function sameHolderStep(previous, current) {
  return previous?.state === 'available' && current?.state === 'available' &&
    !!previous.next && !!current.next && current.block >= previous.block &&
    current.action === previous.action && current.amount === previous.amount &&
    current.next.step === previous.next.step && current.next.to === previous.next.to &&
    current.next.data === previous.next.data && current.before.staked === previous.before.staked &&
    (!previous.approval || current.before.allowance === previous.before.allowance) &&
    current.rewards >= previous.rewards;
}
