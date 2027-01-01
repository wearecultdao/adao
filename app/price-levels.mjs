import { targetRange } from '../lib/trustee-rules.mjs';

// The WIP quotes token 0 per token 1 (e.g. ENA per WETH). V3 ticks
// increase in the opposite direction. USD is only an estimate for display.
const maxTick = 887272;
const logBase = Math.log1p(.0001);
const valid = n => Number.isFinite(n) && n > 0;
export const ticks = (lo, hi) => lo + ' to ' + hi;
export const formatLevel = n => valid(n) ? n.toLocaleString('en-US', {maximumSignificantDigits:7}) : '—';
export const editableLevel = n => valid(n) ? String(Number(n.toPrecision(9))) : '';
const percent = n => n.toLocaleString('en-US',{maximumFractionDigits:3}) + '%';

export function priceLevels(info) {
  const { prices, selected } = info ?? {};
  if (!prices || !selected?.pair) return;
  const { decimals0, decimals1, spot, usd1 } = prices;
  if (![decimals0,decimals1].every(d => Number.isInteger(d) && d >= 0 && d <= 255)) return;
  const [base, quote] = selected.pair.split('/');
  const unit = base + ' per ' + quote;
  const scale = 10 ** (decimals1 - decimals0);
  const at = tick => scale / 1.0001 ** tick;
  const current = valid(spot) ? 1 / spot : at(info.settings.currentTick);
  // Draw the actual price between ticks. Trading decisions still use the contract tick.
  const spotTick = valid(spot) ? (Math.log(scale) - Math.log(current)) / logBase : info.settings.currentTick;
  function toTick(value, step) {
    if (!valid(value) || !Number.isSafeInteger(step) || step < 1) return NaN;
    const tick = Math.round((Math.log(scale) - Math.log(value)) / logBase / step) * step;
    return Math.abs(tick) <= maxTick ? tick || 0 : NaN;
  }
  function dollars(level) {
    const price = usd1 / level;
    return valid(price) ? '$' + price.toLocaleString('en-US', {maximumSignificantDigits:5}) : '';
  }
  function usdRange(lo, hi) {
    const low = dollars(at(lo)), high = dollars(at(hi));
    return low && high ? '≈ ' + low + ' – ' + high + ' per ' + base : '';
  }
  // Each row reads from its own minimum to its maximum. The dollar and
  // reciprocal ranges therefore start at the right handle of the slider.
  function span(lo, hi) {
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo >= hi || lo < -maxTick || hi > maxTick) return;
    const min = at(hi), max = at(lo);
    return {
      pair: formatLevel(min) + ' – ' + formatLevel(max),
      inverse: formatLevel(1 / max) + ' – ' + formatLevel(1 / min),
      usd: dollars(max) && dollars(min) ? '≈ ' + dollars(max) + ' – ' + dollars(min) : '',
      width: percent(Math.expm1((hi - lo) * logBase) * 100) + ' · ' + (hi - lo).toLocaleString('en-US') + ' ticks'
    };
  }
  function range(lo, hi, withUsd = false) {
    const levels = formatLevel(at(hi)) + ' – ' + formatLevel(at(lo)) + ' ' + unit;
    const usd = withUsd && usdRange(lo,hi);
    return usd ? levels + ' (' + usd + ')' : levels;
  }
  return { current, spotTick, base, quote, unit, at, toTick, dollars, usdRange, span, range };
}

export function centeredRange(value, info) {
  return targetRange({...info.settings, position:0n, manualRangeEnabled:false, bandWidthTicks:value});
}

export function widthLabel(value, centered, info, withUsd = false) {
  const levels = priceLevels(info);
  if (!levels) return value + ' ticks';
  if (centered) {
    const {lower,upper} = centeredRange(value,info);
    return levels.range(lower,upper,withUsd);
  }
  if (!value) return '0%';
  const factor = 1.0001 ** value;
  return '−' + percent(100 * (1 - 1 / factor)) + ' / +' + percent(100 * (factor - 1));
}
