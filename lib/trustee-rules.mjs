import { decode, encode } from './multicall.mjs';

const maxTick = 887272;
const day = 86400;
const reads = {
  tickSpacing: 'int24',
  slippageBps: 'uint24', priceLimitBps: 'uint24', twapDeviationBps: 'uint24', twapWindowSeconds: 'uint32',
  bandWidthTicks: 'int24', lastCompoundTimestamp: 'uint256', lastRebalanceTimestamp: 'uint256',
  automationRebalanceCooldown: 'uint256', rebalanceHysteresisTicks: 'int24', rebalanceMode: 'uint8',
  autoCenterEnabled: 'bool', compoundInterval: 'uint256',
  manualRangeEnabled: 'bool', manualLowerTick: 'int24', manualUpperTick: 'int24',
  nextRangeDownSet: 'bool', nextLowerTickDown: 'int24', nextUpperTickDown: 'int24',
  nextRangeUpSet: 'bool', nextLowerTickUp: 'int24', nextUpperTickUp: 'int24',
  rebalanceTriggerEnabled: 'bool', rebalanceTriggerTick: 'int24', rebalanceTriggerLower: 'int24',
  rebalanceTriggerUpper: 'int24', rebalanceTriggerDirectionUp: 'bool',
  outOfRangeWait: 'uint256', outOfRangeSince: 'uint256', hasIncoming: 'bool'
};
const keys = Object.keys(reads);
export const trusteeReads = [
  ...keys.map(k => [k + '()', [reads[k]]]),
  ['getPosition()', ['uint256', 'int24', 'int24', 'uint128']],
  ['checkRebalance()', ['bool', 'int24', 'int24', 'int24', 'uint128']]
];

function check(ok) {
  if (!ok) throw new Error('Could not verify the pool settings.');
}

// checkUpkeep depends on msg.sender. Read it directly as the trustee, separately
// from the public aggregate. The headline bool in checkRebalance is not permission.
export function decodeTrusteeState(raws, upkeepRaw) {
  check(raws.length === trusteeReads.length);
  const results = trusteeReads.map(([, types], i) => decode(types, raws[i]));
  const state = {};
  keys.forEach((key, i) => {
    const [value] = results[i];
    if (typeof value === 'boolean') state[key] = value;
    else {
      check(Number.isSafeInteger(Number(value)));
      state[key] = Number(value);
    }
  });
  const [position, lower, upper, liquidity] = results.at(-2);
  const [, currentTick, lo, hi, remaining] = results.at(-1);
  check(lower === lo && upper === hi && liquidity === remaining);
  check(state.tickSpacing > 0 && state.rebalanceMode <= 2 && Math.abs(Number(currentTick)) <= maxTick);
  check(state.automationRebalanceCooldown >= day && state.automationRebalanceCooldown <= 7 * day);
  check(state.outOfRangeWait <= 365 * day);
  check(position ? validRange(state, Number(lower), Number(upper)) : !lower && !upper && !liquidity);
  let upkeepAction = 0;
  if (upkeepRaw !== undefined) {
    const [needed, data] = decode(['bool', 'bytes'], upkeepRaw);
    check(needed ? /^0x0{63}[1-4]$/.test(data) : data === '0x');
    if (needed) upkeepAction = Number(data);
  }
  return { ...state, position, lower: Number(lower), upper: Number(upper), liquidity,
    currentTick: Number(currentTick), automationPaused: state.rebalanceMode === 0, upkeepAction };
}

function operation(signature, label, ...fields) {
  const name = signature.split('(')[0];
  return [name, Object.freeze({ signature, label, fields: Object.freeze(fields) })];
}

// Only pool strategy instructions. No owner, funding, payment or wallet calls.
export const trusteeMethods = Object.freeze(Object.fromEntries([
  operation('executeRebalance()', 'Rebalance now'),
  operation('performUpkeep(bytes)', 'Run the rebalance rule'),
  operation('setRebalanceMode(uint8)', 'Rebalancing access', 'rebalanceMode'),
  operation('setAutomationPaused(bool)', 'Pause or resume rebalancing', 'automationPaused'),
  operation('setAutoCenterEnabled(bool)', 'Automatic centering', 'autoCenterEnabled'),
  operation('setBandWidthTicks(int24)', 'Range width', 'bandWidthTicks'),
  operation('setManualRange(int24,int24)', 'Set a manual range', 'manualLowerTick', 'manualUpperTick'),
  operation('setManualRangeEnabled(bool)', 'Use the manual range', 'manualRangeEnabled'),
  operation('setNextRangeLower(int24,int24)', 'Next range below', 'nextLowerTickDown', 'nextUpperTickDown'),
  operation('setNextRangeUpper(int24,int24)', 'Next range above', 'nextLowerTickUp', 'nextUpperTickUp'),
  operation('clearNextRanges()', 'Clear next ranges'),
  operation('setRebalanceTrigger(int24,int24,int24,bool)', 'Set a rebalance trigger',
    'rebalanceTriggerTick', 'rebalanceTriggerLower', 'rebalanceTriggerUpper', 'rebalanceTriggerDirectionUp'),
  operation('clearRebalanceTrigger()', 'Clear the rebalance trigger'),
  operation('setOutOfRangeWait(uint256)', 'Out-of-range wait', 'outOfRangeWait'),
  operation('setAutomationRebalanceCooldown(uint256)', 'Rule cooldown', 'automationRebalanceCooldown'),
  operation('setRebalanceHysteresisTicks(int24)', 'Distance past the boundary', 'rebalanceHysteresisTicks'),
  operation('setCompoundInterval(uint256)', 'Fee collection interval', 'compoundInterval'),
  operation('setSettings(uint24,uint24,uint24)', 'Swap limits', 'slippageBps', 'priceLimitBps', 'twapDeviationBps'),
  operation('setTwapWindow(uint32)', 'Average price window', 'twapWindowSeconds')
]));

function validRange({ tickSpacing }, lo, hi) {
  return lo >= -maxTick && hi <= maxTick && lo < hi && lo % tickSpacing === 0 && hi % tickSpacing === 0;
}

// PoolCore._selectRebalanceTicks uses strict interior bounds for the trigger,
// inclusive bounds for the next ranges, and rounds a centered tie downward.
export function targetRange(s) {
  const { position, currentTick: tick, lower, upper, tickSpacing: step, bandWidthTicks: width } = s;
  if (position) {
    if (s.rebalanceTriggerEnabled && tick > lower && tick < upper &&
        (s.rebalanceTriggerDirectionUp ? tick >= s.rebalanceTriggerTick : tick <= s.rebalanceTriggerTick)) {
      return { lower: s.rebalanceTriggerLower, upper: s.rebalanceTriggerUpper, source: 'trigger' };
    }
    if (tick <= lower && s.nextRangeDownSet) {
      return { lower: s.nextLowerTickDown, upper: s.nextUpperTickDown, source: 'down' };
    }
    if (tick >= upper && s.nextRangeUpSet) {
      return { lower: s.nextLowerTickUp, upper: s.nextUpperTickUp, source: 'up' };
    }
  }
  if (s.manualRangeEnabled) return { lower: s.manualLowerTick, upper: s.manualUpperTick, source: 'manual' };
  const floor = Math.floor(tick / step) * step;
  const ceil = floor + step;
  const center = ceil <= maxTick && ceil - tick < tick - floor ? ceil : floor;
  const start = center - Math.floor(width / step / 2) * step;
  return { lower: start, upper: start + width, source: 'center' };
}

// The opening starts the same 24-hour clock for both trustees. Rule-based
// rebalances may have a longer cooldown and an additional range observation.
export function rebalanceTiming(s, timestamp) {
  const opened = s.position ? s.lastRebalanceTimestamp : 0;
  const manualAt = opened ? opened + day : 0;
  const rulesAt = opened ? opened + s.automationRebalanceCooldown : 0;
  const outside = s.position && (s.currentTick <= s.lower || s.currentTick >= s.upper);
  const rangeReady = !outside || !s.outOfRangeWait ||
    (s.outOfRangeSince > 0 && timestamp >= s.outOfRangeSince + s.outOfRangeWait);
  return { manualAt, rulesAt, manualReady: timestamp >= manualAt, rulesReady: timestamp >= rulesAt && rangeReady };
}

function available(s, method) {
  if (s.terminated || s.retired) return false;
  switch (method) {
    case 'executeRebalance':
    case 'performUpkeep': {
      // The direct simulation takes precedence over the incoming deposit threshold.
      if (s.manualReady === false || !(s.canRebalance ?? (s.position || s.hasIncoming))) return false;
      const { lower, upper } = targetRange(s);
      if (!validRange(s, lower, upper)) return false;
      if (method === 'executeRebalance') return true;
      // Maintain covers public upkeep on existing listed positions.
      return s.rulesReady !== false && s.upkeepAction === 1 &&
        (s.rebalanceMode === 1 || (s.rebalanceMode === 2 && (!s.position || s.listed === false)));
    }
    case 'setManualRangeEnabled': return validRange(s, s.manualLowerTick, s.manualUpperTick);
    case 'clearNextRanges': return s.nextRangeDownSet || s.nextRangeUpSet;
    case 'clearRebalanceTrigger': return s.rebalanceTriggerEnabled;
    default: return true;
  }
}

export function availableTrusteeMethods(state) {
  return Object.keys(trusteeMethods).filter(method => available(state, method));
}

// A direct call always uses the saved settings, even when the editor shows a
// draft. Include invalid drafts here too, until the trustee fixes or undoes them.
export function conflictsWithDraft(s, method, drafts) {
  const editing = (...keys) => drafts.some(d => keys.includes(d.key));
  switch (method) {
    case 'setManualRangeEnabled': return editing('setManualRange');
    case 'clearNextRanges': return editing('setNextRangeLower', 'setNextRangeUpper');
    case 'clearRebalanceTrigger': return editing('setRebalanceTrigger');
    case 'executeRebalance':
    case 'performUpkeep':
      if (editing('setSettings', 'setTwapWindow', 'setManualRange')) return true;
      if (editing('setBandWidthTicks') && targetRange(s).source === 'center') return true;
      if (s.position && editing('setNextRangeLower', 'setNextRangeUpper', 'setRebalanceTrigger')) return true;
      // Fee collection is independent. The direct trustee call also ignores
      // rule access, auto-centering permission and the additional rule timers.
      if (method === 'executeRebalance') return false;
      return editing('setRebalanceMode', 'setAutomationPaused', 'setAutoCenterEnabled', 'setAutomationRebalanceCooldown') ||
        (!!s.position && editing('setOutOfRangeWait', 'setRebalanceHysteresisTicks'));
    default: return false;
  }
}

const activation = {
  setNextRangeLower: 'nextRangeDownSet',
  setNextRangeUpper: 'nextRangeUpSet',
  setRebalanceTrigger: 'rebalanceTriggerEnabled'
};

function validate(s, method, args) {
  const fields = trusteeMethods[method].fields;
  if (!Array.isArray(args) || args.length !== fields.length) return 'Check the number of settings.';
  for (const [i, field] of fields.entries()) {
    if (field === 'automationPaused' || reads[field] === 'bool') {
      if (typeof args[i] !== 'boolean') return 'Choose whether to enable this setting.';
    } else if (!Number.isSafeInteger(args[i])) return 'Enter whole numbers.';
  }
  const [a, b, c] = args;
  const step = s.tickSpacing;
  switch (method) {
    case 'setRebalanceMode':
      if (a < 0 || a > 2) return 'Choose manual, trustees or public.';
      break;
    case 'setSettings':
      if (a < 1 || a > 200) return 'Use 1 to 200 basis points for slippage.';
      if (b < 1 || b > 250) return 'Use 1 to 250 basis points for the price limit.';
      if (c < 1 || c > 50) return 'Use 1 to 50 basis points for the average price deviation.';
      break;
    case 'setTwapWindow':
      if (a < 60 || a > 3600) return 'Use a window of 1 to 60 minutes.';
      break;
    case 'setCompoundInterval':
      if (a < 3600 || a > 365 * day) return 'Use a fee interval of 1 hour to 365 days.';
      break;
    case 'setOutOfRangeWait':
      if (a < 0 || a > 365 * day) return 'Use a wait of 0 to 365 days.';
      break;
    case 'setAutomationRebalanceCooldown':
      if (a < day || a > 7 * day) return 'Use a rule cooldown of 24 hours to 7 days.';
      break;
    case 'setBandWidthTicks':
    case 'setRebalanceHysteresisTicks': {
      const min = method === 'setBandWidthTicks' ? step : 0;
      if (a < min || a > 20000 || a % step !== 0) {
        return 'Use a multiple of ' + step + ' from ' + min + ' to ' + Math.floor(20000 / step) * step + ' ticks.';
      }
      break;
    }
    case 'setManualRange':
    case 'setNextRangeLower':
    case 'setNextRangeUpper':
    case 'setRebalanceTrigger': {
      // The trigger tick itself need not be aligned, only the two range boundaries.
      const trigger = method === 'setRebalanceTrigger';
      if (trigger && Math.abs(a) > maxTick) return 'Use a trigger tick from −887272 to 887272.';
      const [lo, hi] = trigger ? [b, c] : [a, b];
      if (lo >= hi) return 'The lower tick must be below the upper tick.';
      if (!validRange(s, lo, hi)) return 'Use ticks from −887272 to 887272 in multiples of ' + step + '.';
      break;
    }
  }
  // Clearing these instructions leaves the old ticks in storage. Re-enabling
  // them with the same values is a real change.
  if (activation[method] && !s[activation[method]]) return;
  if (fields.length && fields.every((key, i) => s[key] === args[i])) return 'This setting is already in effect.';
}

export function prepareTrusteeCall(state, method, args = []) {
  if (typeof method !== 'string' || !Object.hasOwn(trusteeMethods, method) || !available(state, method)) {
    return { error: 'This action is unavailable for the pool.' };
  }
  const error = validate(state, method, args);
  if (error) return { error };
  const { signature } = trusteeMethods[method];
  const values = method === 'performUpkeep' ? ['0x' + '1'.padStart(64, '0')] : args;
  return { method, signature, args: [...args], data: encode(signature, ...values) };
}
