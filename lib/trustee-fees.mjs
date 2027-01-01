import { AbiCoder, id } from '../vendor/abi.mjs';
import { aggregate, decode, encode } from './multicall.mjs';

// PoolCore's immutable Uniswap V3 position manager. This simulation is
// independent of the module's collection timer and never goes to a wallet.
const manager = '0xC36442b4a4522E871399CD717aBDD847Ab11FE88';
const max128 = (1n << 128n) - 1n;
const abi = AbiCoder.defaultAbiCoder();
const collect = id('collect((uint256,address,uint128,uint128))').slice(0,10);
const positionTypes = ['uint96','address','address','address','uint24','int24','int24','uint128',
  'uint256','uint256','uint128','uint128'];

async function accrued(ctx, {pool,token0,token1}, s) {
  const params = abi.encode(['tuple(uint256,address,uint128,uint128)'],[[s.position,pool,max128,max128]]);
  try {
    // Use the module as both NFT owner and recipient. An aggregate would
    // change msg.sender. This includes fees not yet in tokensOwed.
    const raw = await ctx.call(manager,collect + params.slice(2),pool);
    const [a,b] = decode(['uint256','uint256'],raw);
    if (a <= max128 && b <= max128) return { uncollected:[a,b] };
  } catch { /* Try the manager's last recorded amounts below. */ }
  try {
    const [[ok,raw]] = await aggregate(ctx.call,[[manager,true,encode('positions(uint256)',s.position)]]);
    if (!ok) return;
    const p = decode(positionTypes,raw);
    if (p[2] === token0 && p[3] === token1 && Number(p[5]) === s.lower &&
        Number(p[6]) === s.upper && p[7] === s.liquidity) {
      return { uncollected:[p[10],p[11]], recorded:true };
    }
  } catch { /* Missing amounts are unknown, never zero. */ }
}

async function reservedFees(ctx,pool) {
  // The module keeps previously collected fees separate from idle principal
  // when a rebalance replaces an NFT. Only undistributed balances remain here.
  try {
    const rows = await aggregate(ctx.call,['earned0()','earned1()'].map(method => [pool,true,encode(method)]));
    if (rows.every(([ok]) => ok)) return rows.map(([,raw]) => decode(['uint256'],raw)[0]);
  } catch { /* The position preview can still be useful on its own. */ }
}

export async function readFees(ctx, selected, settings) {
  if (!settings.position) return;
  const [current,reserved] = await Promise.all([accrued(ctx,selected,settings),reservedFees(ctx,selected.pool)]);
  const end = settings.lastCompoundTimestamp + settings.compoundInterval;
  return { ...current, reserved, intervalEnd:ctx.timestamp <= end ? end : undefined };
}

function usdEstimate(amounts, prices) {
  let total = 0;
  for (const [i,amount] of amounts.entries()) {
    if (!amount) continue;
    const rate = prices?.['usd'+i], decimals = prices?.['decimals'+i];
    if (!Number.isInteger(decimals) || !Number.isFinite(rate) || rate <= 0) return;
    total += Number(amount) / 10 ** decimals * rate;
  }
  if (!Number.isFinite(total)) return;
  if (total > 0 && total < .01) {
    return total < 1e-8 ? '<$0.00000001' : '≈ $' + total.toLocaleString('en-US',{maximumSignificantDigits:3});
  }
  return '≈ ' + total.toLocaleString('en-US',{style:'currency',currency:'USD'});
}

function formatAmount(amount, decimals, exact) {
  if (!Number.isInteger(decimals)) return amount.toLocaleString('en-US') + ' base units';
  if (!exact) return (Number(amount) / 10 ** decimals).toLocaleString('en-US',{maximumSignificantDigits:6});
  const digits = amount.toString().padStart(decimals+1,'0');
  const point = digits.length - decimals;
  const fraction = digits.slice(point).replace(/0+$/,'');
  return BigInt(digits.slice(0,point)).toLocaleString('en-US') + (fraction ? '.' + fraction : '');
}

function pairAmounts(amounts, {selected,prices}, exact = false) {
  if (!amounts) return 'Unavailable';
  const tokens = selected.pair.split('/');
  return amounts.map((amount,i) => formatAmount(amount,prices?.['decimals'+i],exact) + ' ' + tokens[i]).join(' · ');
}

export function positionValue(info) {
  const amounts = info.prices?.principal;
  if (!amounts || !info.settings.position) return;
  return {tokens:pairAmounts(amounts,info), usd:usdEstimate(amounts,info.prices)};
}

export function feePreview(info) {
  const {settings,prices,fees} = info;
  if (!settings.position) return {label:'Fees · No open position'};
  const {reserved,uncollected,recorded,intervalEnd} = fees ?? {};
  if (!uncollected && !reserved) return {label:'Fees · Unavailable'};
  const total = reserved && uncollected && reserved.map((amount,i) => amount + uncollected[i]);
  return {
    label:!total ? 'Fees · Partial data' : recorded ? 'Recorded fees' : 'Pending fees',
    tokens:total && pairAmounts(total,info,true),
    usd:total && usdEstimate(total,prices),
    rows:[[recorded ? 'Uncollected (recorded)' : 'Uncollected',pairAmounts(uncollected,info,true)],
      ['Reserved',pairAmounts(reserved,info,true)]],
    note:recorded ? 'The live estimate is unavailable. Recent fees may be missing.' :
      'Reserved fees are already in the module and await distribution.',
    intervalEnd
  };
}
