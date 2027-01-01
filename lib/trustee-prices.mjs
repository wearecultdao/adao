import { aggregate, decode, encode } from './multicall.mjs';
import { getAddress } from '../vendor/abi.mjs';
import { positionAmounts } from './position-value.mjs';

// Mainnet display references, with the same feeds and freshness limit as the WIP.
// A stablecoin has no implicit dollar peg here.
const maxAge = 172800;
const tokens = new Map([
  ['0x57e114B691Db790C35207b2e685D4A43181e6061', { decimals: 18 }], // ENA
  ['0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599', { decimals: 8 }], // WBTC
  ['0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', { decimals: 18, feed: '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419' }],
  ['0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', { decimals: 6, feed: '0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6' }],
  ['0xdAC17F958D2ee523a2206206994597C13D831ec7', { decimals: 6, feed: '0x3E7d1eAB13ad0104d2750B8863b489D65364e32D' }]
]);

const roundTypes = ['uint80', 'int256', 'uint256', 'uint256', 'uint80'];
const slotTypes = ['uint160', 'int24', 'uint16', 'uint16', 'uint16', 'uint8', 'bool'];
const positive = value => Number.isFinite(value) && value > 0;

// A missing or malformed optional read must not invalidate the trustee's settings.
async function optional(ctx, requests) {
  const rows = await aggregate(ctx.call, requests.map(([to, signature]) =>
    [to, true, encode(signature)])).catch(() => []);
  return requests.map(([, , types], i) => {
    if (!rows[i]?.[0]) return;
    try { return decode(types, rows[i][1]); } catch { return; }
  });
}

function usdReference(now, decimals, round) {
  if (!round || !decimals || !Number.isSafeInteger(now)) return;
  const [id, answer, , timestamp, answeredInRound] = round;
  const updatedAt = Number(timestamp);
  if (!id || answeredInRound < id || !updatedAt || updatedAt > now || now - updatedAt > maxAge) return;
  const price = Number(answer) / 10 ** Number(decimals[0]);
  if (positive(price)) return { price, updatedAt };
}

// Token 1 per token 0. checkRebalance() already returned the pool tick at this
// same block. It also gives a close reference if slot0() cannot be read.
async function marketPrices(ctx, market, tick, token0, token1, position) {
  const base = 1.0001 ** tick;
  if (!market || !BigInt(market)) return { ratio:base };
  const requests = [[market, 'slot0()', slotTypes]];
  // getPosition() already reads this NFT's liquidity from the position manager.
  // Uniswap's active liquidity includes the lower tick and excludes the upper.
  const active = position?.position > 0n && position.liquidity > 0n &&
    position.lower <= tick && tick < position.upper;
  if (active) requests.push([market, 'liquidity()', ['uint128']],
    [market, 'token0()', ['address']], [market, 'token1()', ['address']]);
  const [slot, total, left, right] = await optional(ctx, requests);
  if (!slot || Number(slot[1]) !== tick) return { ratio:base };
  const ratio = (Number(slot[0]) / 2 ** 96) ** 2;
  // At a boundary the price may be exactly at the next tick.
  if (ratio < base * (1 - 1e-9) || ratio > base * (1.0001 + 1e-9)) return { ratio:base };
  if (!slot[6] || !position || (active && (left?.[0] !== getAddress(token0) ||
      right?.[0] !== getAddress(token1) || total?.[0] < position.liquidity))) return { ratio };
  const principal = positionAmounts(slot[0], tick, position);
  if (active && total?.[0] >= position.liquidity) {
    return { ratio, principal, share:Number(position.liquidity) / Number(total[0]) };
  }
  return { ratio, principal };
}

export async function readPrices(ctx, { pool, token0, token1 }, tick, position) {
  const requests = [[pool, 'pool()', ['address']]];
  const sources = [token0, token1].map(address => {
    const { decimals, feed } = tokens.get(getAddress(address)) ?? {};
    const index = requests.length;
    if (feed) requests.push([feed, 'decimals()', ['uint8']], [feed, 'latestRoundData()', roundTypes]);
    if (decimals === undefined) requests.push([address, 'decimals()', ['uint8']]);
    return { index, decimals, feed };
  });
  const rows = await optional(ctx, requests);
  const [decimals0, decimals1] = sources.map(({ decimals, index }) => decimals ?? Number(rows[index]?.[0]));
  if (![decimals0, decimals1].every(Number.isInteger)) return;
  const { ratio, share, principal } = await marketPrices(ctx, rows[0]?.[0], tick, token0, token1, position);
  const spot = ratio * 10 ** (decimals0 - decimals1);
  const prices = { decimals0, decimals1, spot };
  if (share !== undefined) prices.share = share;
  if (principal) prices.principal = principal;
  const [left, right] = sources.map(({ feed, index }) =>
    feed && usdReference(ctx.timestamp, rows[index], rows[index + 1]));
  if (!left && !right) return prices;
  const usd0 = left?.price ?? right.price * spot;
  const usd1 = right?.price ?? left.price / spot;
  if (positive(usd0) && positive(usd1)) {
    prices.usd0 = usd0;
    prices.usd1 = usd1;
    prices.updatedAt = Math.min(left?.updatedAt ?? Infinity, right?.updatedAt ?? Infinity);
  }
  return prices;
}
