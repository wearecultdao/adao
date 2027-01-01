import { vault, treasury } from './deployment.mjs';
export { vault, treasury };
import { readMainnet, Revert } from './rpc.mjs';

const cult = '0xf0f9D895aCa5c8678f706FB8216fa22957685A13';

export function formatCult(raw) {
  const digits = raw.toString().padStart(19, '0');
  const units = BigInt(digits.slice(0, -18)).toLocaleString('en-US');
  const fraction = digits.slice(-18).replace(/0+$/, '');
  return fraction ? units + '.' + fraction : units;
}

function decode(data, size) {
  if (typeof data !== 'string' || data.length !== 2 + size * 64 || !/^0x[0-9a-f]+$/i.test(data)) {
    throw new Error('Invalid contract response');
  }
  return data.slice(2).match(/.{64}/g).map(word => BigInt('0x' + word));
}

async function simulate(call, selector) {
  try {
    return await call(vault, selector);
  } catch (error) {
    if (error instanceof Revert) return null;
    throw error;
  }
}

export async function checkStake({ call, block }) {
  const [balance, simulation, decimals] = await Promise.all([
    call(vault, '0x57fd0ef1'), // unstakedDonations()
    simulate(call, '0xb678ce7b'), // stakeDonations()
    call(cult, '0x313ce567')   // decimals()
  ]);
  const [idle] = decode(balance, 1);
  if (decode(decimals, 1)[0] !== 18n) throw new Error('Unexpected CULT units');
  // The zero-balance branch returns (0, 0) before any external staking checks.
  if (simulation === null && idle > 0n) return { state: 'blocked', block };
  const [principal, forwarded] = decode(simulation, 2);
  if (principal !== idle || (idle === 0n && forwarded !== 0n)) {
    throw new Error('Inconsistent staking result');
  }
  return { state: idle === 0n ? 'empty' : 'available', block, principal, forwarded };
}

export async function checkHarvest({ call, block }) {
  const [estimate, simulation] = await Promise.all([
    call(vault, '0xeded3fda'), // pendingRewards()
    simulate(call, '0x4641257d') // harvest()
  ]);
  const [pending] = decode(estimate, 1);
  if (simulation === null) return { state: 'blocked', block, pending };
  // The pool's estimate is gross. Only harvest() reports the net treasury receipt.
  const [forwarded] = decode(simulation, 1);
  if (forwarded === 0n) return { state: 'empty', block, pending, forwarded };
  const [destination, decimals] = await Promise.all([
    call(vault, '0x61d027b3'), // treasury()
    call(cult, '0x313ce567') // decimals()
  ]);
  if (decode(destination, 1)[0] !== BigInt(treasury) || decode(decimals, 1)[0] !== 18n) {
    throw new Error('Unexpected vault configuration');
  }
  return { state: 'available', block, pending, forwarded };
}

export function vaultActions({ stake, harvest }) {
  const entries = [];
  if (stake?.state === 'available') {
    entries.push({ kind: 'stake', ...stake });
    // The deposit claims the pool's outstanding rewards before adding principal.
    if (stake.forwarded > 0n) return entries;
  }
  if (harvest?.state === 'available') entries.push({ kind: 'harvest', ...harvest });
  return entries;
}

export async function readVault(fetchImpl) {
  return (await readMainnet({ stake: checkStake }, fetchImpl)).stake;
}
