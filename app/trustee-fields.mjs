import { targetRange, trusteeMethods } from '../lib/trustee-rules.mjs';
import { priceLevels, ticks, editableLevel, formatLevel, centeredRange, widthLabel } from './price-levels.mjs';

export const modes = ['Off', 'Trustees only', 'Anyone'];
export const limits = { slippageBps: ['Slippage', 2], priceLimitBps: ['Price limit', 2.5], twapDeviationBps: ['TWAP deviation', .5] };
export const durations = { compoundInterval: 'Fee collection interval', twapWindowSeconds: 'TWAP window',
  outOfRangeWait: 'Out-of-range wait', automationRebalanceCooldown: 'Rule cooldown' };
const units = [['days', 86400], ['hours', 3600], ['minutes', 60], ['seconds', 1]];
const unitFor = time => units.find(([, size]) => !(time % size));
export function duration(time) {
  const [unit, size] = unitFor(time);
  return time ? time / size + ' ' + (time === size ? unit.slice(0, -1) : unit) : 'Off';
}
const direction = up => up ? 'at or above' : 'at or below';
const modesHint = [
  'Trustees can still rebalance directly. Rule-based rebalancing stops.',
  'Only pool trustees can run the rebalance rules.',
  'Anyone can run the rules on an existing position. A trustee still opens the first position.'
];
export function element(tag, text, cls) {
  const e = document.createElement(tag);
  if (text != null) e.textContent = text;
  if (cls) e.className = cls;
  return e;
}

export function methodLabel(method, s, info) {
  if (priceLevels(info)) {
    if (method === 'setNextRangeLower') return 'Exit above';
    if (method === 'setNextRangeUpper') return 'Exit below';
  }
  if (method === 'executeRebalance' && !s.position) return 'Open a position';
  if (method === 'setManualRangeEnabled') return s.manualRangeEnabled ? 'Disable the manual range' : 'Enable the manual range';
  if (method === 'setAutoCenterEnabled') return (s.autoCenterEnabled ? 'Disable' : 'Enable') + ' automatic centering';
  if (method === 'setRebalanceMode') return 'Rebalancing mode';
  return trusteeMethods[method].label;
}

// The direct and rule-based actions share a target, decided at execution.
export function describePosition(target, s, info, method) {
  const levels = priceLevels(info);
  const { lower, upper, source } = target;
  const range = levels ? levels.range(lower,upper,true) : 'ticks ' + ticks(lower,upper);
  const sources = { manual:'manual range', trigger:'trigger', up:levels ? 'exit below' : 'upper preset',
    down:levels ? 'exit above' : 'lower preset', center:'centered range' };
  return (s.position ? 'Replace position #' + s.position : 'Open a position') + ' using pool funds.' +
    (method === 'performUpkeep' ? ' The rebalance rules apply.' :
      method === 'executeRebalance' ? ' The pool uses your direct instruction.' : '') +
    ' Expected range · ' + range + ' (' + sources[source] + ').' +
    ' The pool chooses the range at execution. Both trustees and automation must then wait at least 24 hours.' +
    (s.rebalanceTriggerEnabled ? ' This clears the trigger.' : '') +
    (['up','down'].includes(source) ? ' Both presets clear.' : source === 'manual' ? ' The manual range turns off.' : '');
}

export function describeAction(request, s, info) {
  const levels = priceLevels(info);
  const range = (lo, hi) => levels ? levels.range(lo,hi,true) : 'ticks ' + ticks(lo,hi);
  const { method, args: [a, b, c, up], target } = request;
  if (target) return describePosition(target,s,info,method);
  switch (method) {
    case 'setAutomationPaused': return a ? 'Pause rule-based rebalancing.' : 'Resume rule-based rebalancing for trustees only.';
    case 'setRebalanceMode': return 'Set rule access to ' + (a === 2 ? 'public' : modes[a].toLowerCase()) + '. ' + modesHint[a];
    case 'setSettings': return 'Set slippage to ' + a/100 + '%, the price limit to ' + b/100 + '% and TWAP deviation to ' + c/100 +
      '%. The last two limits apply to the square root of the price.';
    case 'setBandWidthTicks': return levels ?
      'At the current price this width would span ' + widthLabel(a,true,info,true) + '. The range moves with the market.' :
      'Set the centered range width to ' + a + ' ticks.';
    case 'setRebalanceHysteresisTicks': return 'Set the required distance past the boundary to ' + widthLabel(a,false,info) + '.';
    case 'setManualRange': return 'Save the manual range at ' + range(a,b) + (s.manualRangeEnabled ? ' for one use.' : '. Enable it separately.');
    case 'setManualRangeEnabled': return (a ? 'Enable' : 'Disable') + ' the manual range at ' +
      range(s.manualLowerTick, s.manualUpperTick) + (a ? ' for one use.' : '.');
    case 'setAutoCenterEnabled': return (a ? 'Enable' : 'Disable') + ' automatic centering for rule-based rebalancing.';
    case 'clearNextRanges': return 'Clear both range presets. The current position stays unchanged.';
    case 'setNextRangeLower':
    case 'setNextRangeUpper': return 'Use ' + range(a,b) + ' on exit ' +
      ((method === 'setNextRangeLower') === !!levels ? 'above' : 'below') + ' the range. Using either preset clears both.';
    case 'setRebalanceTrigger': return 'Use ' + range(b,c) + (levels ?
      ' when the in-range price is ' + direction(!up) + ' ' + formatLevel(levels.at(a)) + ' ' + levels.unit :
      ' when the in-range tick is ' + direction(up) + ' ' + a) + '. Every rebalance clears the trigger.';
    case 'setOutOfRangeWait': return (a ? 'Wait ' + duration(a) + ' after leaving the range.' : 'Remove the out-of-range wait.') +
      (s.outOfRangeSince ? ' This clears the current observation.' : '');
    case 'setAutomationRebalanceCooldown': return 'Set the rule cooldown to ' + duration(a) + '. Both trustees must still wait 24 hours after opening or rebalancing.';
    case 'setCompoundInterval': return 'Set the fee collection interval to ' + duration(a) + '.';
    case 'setTwapWindow': return 'Set the TWAP window to ' + duration(a) + '.';
    default: return methodLabel(method, s) + '.';
  }
}

function control(parent, title, field, value, options) {
  const label = element('label', title);
  const input = element(options ? 'select' : 'input');
  input.name = field;
  if (options) options.forEach(([name, id]) => input.add(new Option(name, String(id))));
  else {
    input.type = 'number';
    input.required = true;
    input.step = '1';
  }
  input.value = String(value);
  label.append(input);
  parent.append(label);
  return input;
}

function timeControl(parent, field, value) {
  if (field === 'automationRebalanceCooldown') {
    // Preserve the exact contract value until the trustee actively chooses
    // one of the day presets, including on undo and after a refresh.
    const days = Array.from({length:7}, (_,i) => (i+1)*86400);
    if (!days.includes(value)) days.unshift(value);
    parent.className = 'pool-inline';
    const select = control(parent,durations[field],field,value,days.map(n => [duration(n),n]));
    parent.append(element('p','Both trustees and automation wait 24h after this pool opens or rebalances. Extra time applies only to rules.','pool-note'));
    return () => +select.value;
  }
  parent.className = 'pool-time';
  const [, initial] = unitFor(value);
  const amount = control(parent, durations[field], field, value / initial);
  amount.min = '0';
  const unit = control(parent, '', field + 'Unit', initial, units);
  unit.setAttribute('aria-label', durations[field] + ' unit');
  amount.oninput = () => {
    for (const [i, [label]] of units.entries()) {
      unit.options[i].textContent = amount.valueAsNumber === 1 ? label.slice(0, -1) : label;
    }
  };
  amount.oninput();
  return () => amount.valueAsNumber * Number(unit.value);
}

function exactFields(parent, id, open = false, conversions = false) {
  const box = element('details', null, 'pool-exact');
  box.id = 'pool-exact-' + id;
  box.open = open;
  box.append(element('summary',conversions ? 'Prices & ticks' : 'Exact ticks'));
  parent.append(box);
  return box;
}

function makeSlider(key, title, step) {
  const slider = element('input');
  slider.type = 'range';
  slider.step = String(step);
  slider.dataset.slider = key;
  slider.setAttribute('aria-label', title);
  return slider;
}

// Keep a single integer value behind each handle. Prices snap on blur, while
// the preview, USD equivalent and calldata always use the same valid level.
function priceInput(parent, raw, text, levels, equivalent) {
  const label = element('label',text);
  // Match the overview at rest. Keep native decimal editing on focus so
  // the browser handles the local keyboard and decimal separator.
  const field = element('span',null,'pool-price');
  const price = element('input');
  price.type = 'number';
  price.step = 'any';
  price.inputMode = 'decimal';
  price.dataset.price = raw.name;
  price.setAttribute('aria-label', text + ' in ' + levels.unit);
  const display = element('span');
  display.setAttribute('aria-hidden','true');
  field.append(price,display);
  label.append(field);
  parent.append(label);
  const render = () => {
    const level = raw.validity.valid ? levels.at(raw.valueAsNumber) : NaN;
    if (document.activeElement !== price) price.value = editableLevel(level);
    display.textContent = Number.isFinite(level) ? formatLevel(level) : '';
    if (equivalent) {
      const value = levels.dollars(level);
      equivalent.textContent = value ? 'Trigger · ≈ ' + value + ' per ' + levels.base : '';
    }
  };
  price.oninput = () => {
    const tick = levels.toTick(price.valueAsNumber, +raw.step);
    raw.value = Number.isFinite(tick) ? String(tick) : '';
    raw.oninput();
  };
  price.onblur = () => { if (raw.validity.valid) price.value = editableLevel(levels.at(raw.valueAsNumber)); };
  raw.oninput = render;
  render();
  return render;
}

function rangeReadout(parent, exact, field, levels, centered = false) {
  // One compact readout stays with the slider. Conversions and exact
  // values remain synchronized in the same disclosure as the tick inputs.
  const title = element('span',levels.unit);
  if (!centered) title.className = 'pool-spot';
  const width = element('span');
  const line = element('div',null,'pool-range-line');
  line.append(title,width);
  parent.append(line);
  const list = element('dl',null,'pool-range-summary');
  list.dataset.range = field;
  const rows = {};
  const titles = {pair:levels.unit, inverse:levels.quote + ' per ' + levels.base,
    usd:'USD per ' + levels.base, width:'Width'};
  for (const [key,title] of Object.entries(titles)) {
    const name = element('dt',title);
    if (key === 'width') name.title = 'Increase from minimum to maximum price and distance in ticks';
    const value = element('dd');
    value.dataset.unit = key;
    rows[key] = value;
    list.append(name,value);
  }
  exact.querySelector('summary').after(list);
  return (lo,hi) => {
    const span = levels.span(lo,hi);
    width.textContent = 'Width ' + (span?.width.split(' · ')[0] ?? '—');
    if (centered) title.textContent = (span?.pair ?? '—') + ' ' + levels.unit;
    for (const [key,row] of Object.entries(rows)) {
      row.textContent = span?.[key] || (span && key === 'usd' ? 'Unavailable' : '—');
    }
  };
}

// The whole rail is a hit target. A touch or click moves the nearer end.
// Native range inputs still handle keyboard and assistive-technology input.
function enableRail(rail, low, high, extend, expand) {
  let drag, timer;
  function apply() {
    const {slider,origin,x,scale,shift} = drag;
    // Measure against the scale at pointer-down. Changing the viewport must
    // not feed back into the next pointer position or the opposite handle.
    const value = origin + x * scale + shift;
    if (value < +low.min || value > +high.max) extend(value);
    const before = slider.value;
    slider.value = String(value);
    if (before !== slider.value) slider.dispatchEvent(new Event('input',{bubbles:true}));
  }
  function advance() {
    timer = undefined;
    if (!drag || !rail.isConnected || !rail.hasPointerCapture(drag.id) || document.hidden) return;
    const {slider,scale,direction} = drag;
    const before = slider.value;
    drag.shift += direction * Math.max(+slider.step, 5 * scale);
    apply();
    if (before !== slider.value) timer = setTimeout(advance, 100);
  }
  function move(event) {
    if (drag?.id !== event.pointerId) return;
    drag.x = event.clientX - drag.start - drag.offset;
    apply();
    const {direction,x,width} = drag;
    if (direction > 0 ? x >= width - 1 : x <= 1) {
      // A finger may have no screen space left to drag beyond the edge.
      if (!timer) timer = setTimeout(advance, 375);
    } else {
      clearTimeout(timer);
      timer = undefined;
    }
  }
  rail.onpointerdown = event => {
    if (event.button !== 0 || !event.isPrimary || drag) return;
    const {left,width} = rail.getBoundingClientRect();
    if (!width) return;
    event.preventDefault();
    const scale = (+low.max - +low.min) / width;
    const offset = slider => event.clientX - left - (+slider.value - +slider.min) / scale;
    const slider = Math.abs(offset(low)) < Math.abs(offset(high)) ? low : high;
    drag = {id:event.pointerId, slider, start:left, scale, width, origin:+low.min,
      direction:slider === high ? 1 : -1, shift:0, offset:Math.abs(offset(slider)) <= 12 ? offset(slider) : 0};
    rail.setPointerCapture(event.pointerId);
    slider.focus({preventScroll:true});
    move(event);
  };
  rail.onpointermove = move;
  rail.onpointerup = move;
  // A touch can reveal the draft bar and move the page under the finger.
  // The rail already handles pointerup. Suppress the follow-up click so it
  // cannot open a disclosure or activate the action now under that point.
  rail.addEventListener('touchend', event => {
    if (event.cancelable) event.preventDefault();
  }, { passive:false });
  rail.onlostpointercapture = () => {
    clearTimeout(timer);
    timer = undefined;
    drag = undefined;
    expand();
  };
  // Keyboard/assistive controls change the native value without a pointer.
  low.onchange = high.onchange = () => { if (!drag) expand(); };
}

function rangeControl(parent, info, fields, trigger, scale = []) {
  const s = info.settings, step = s.tickSpacing;
  const levels = priceLevels(info);
  const fallback = targetRange(s);
  const entry = element('div', null, 'pool-range-entry');
  parent.className = 'pool-range-controls';
  parent.append(entry);
  const exact = exactFields(parent, fields[0], !levels, !!levels);
  const row = () => {
    const line = element('div', null, 'pool-field-pair');
    entry.append(line);
    return line;
  };
  let at, directionInput;
  if (trigger) {
    const controls = row();
    directionInput = control(controls, 'When', fields[3], s.rebalanceTriggerEnabled ? s[fields[3]] : true,
      [['At or above', !levels], ['At or below', !!levels]]);
    at = control(exact, 'Trigger tick', fields[0], s.rebalanceTriggerEnabled ? s[fields[0]] : s.currentTick);
    at.min = '-887272';
    at.max = '887272';
    if (levels) {
      const equivalent = element('p',null,'pool-note');
      exact.append(equivalent);
      priceInput(controls, at, 'Trigger price', levels, equivalent);
    }
  }
  const [left,right] = fields.slice(trigger ? 1 : 0);
  const saved = s[left] < s[right];
  const raw = element('div',null,'pool-field-pair');
  exact.append(raw);
  const lo = control(raw,'Lower tick',left,saved ? s[left] : fallback.lower);
  const hi = control(raw,'Upper tick',right,saved ? s[right] : fallback.upper);
  const limit = Math.floor(887272 / step) * step;
  for (const input of [lo,hi]) {
    input.min = String(-limit);
    input.max = String(limit);
    input.step = String(step);
  }
  if (levels) {
    const bounds = row();
    const rail = element('div', null, 'pool-rail');
    const bar = element('span', null, 'pool-span');
    const current = element('span', null, 'pool-marker');
    const renderMin = priceInput(bounds, hi, 'Min price', levels);
    const renderMax = priceInput(bounds, lo, 'Max price', levels);
    const low = makeSlider(hi.name, 'Minimum price in ' + levels.unit, step);
    const high = makeSlider(lo.name, 'Maximum price in ' + levels.unit, step);
    const report = rangeReadout(entry,exact,left,levels);
    const spotLabel = entry.querySelector('.pool-spot');
    let spot = levels;
    function markPrice(next) {
      spot = next;
      spotLabel.textContent = 'Now ' + formatLevel(spot.current) + ' ' + spot.unit;
      const fraction = (-spot.spotTick - +low.min) / (+low.max - +low.min);
      current.style.left = Math.max(0,Math.min(100,fraction*100)) + '%';
    }
    function show() {
      renderMin();
      renderMax();
      const a = -hi.valueAsNumber, b = -lo.valueAsNumber;
      rail.hidden = !(a < b && lo.validity.valid && hi.validity.valid);
      report(rail.hidden ? NaN : -b, -a);
      if (rail.hidden) return;
      low.value = String(a);
      high.value = String(b);
      low.setAttribute('aria-valuetext',formatLevel(levels.at(-a)) + ' ' + levels.unit);
      high.setAttribute('aria-valuetext',formatLevel(levels.at(-b)) + ' ' + levels.unit);
      const percent = n => Math.max(0, Math.min(100, (n - +low.min) * 100 / (+low.max - +low.min)));
      bar.style.left = percent(a) + '%';
      bar.style.right = (100 - percent(b)) + '%';
      markPrice(spot);
    }
    function viewport(min, max) {
      for (const item of scale) {
        item.low.min = item.high.min = String(Math.max(-limit,Math.floor(min/step)*step));
        item.low.max = item.high.max = String(Math.min(limit,Math.ceil(max/step)*step));
        item.show();
      }
    }
    function rescale() {
      // Give all strategy ranges the same market marker and zoom, just as
      // in the WIP. Recalculate on direct price entry, never during a drag.
      const points = scale.flatMap(({lo,hi}) => [lo,hi]).filter(i => i.validity.valid).map(i => -i.valueAsNumber);
      const lower = Math.min(-spot.spotTick,...points), upper = Math.max(-spot.spotTick,...points);
      const buffer = Math.max(step * 8, (upper - lower)/2);
      viewport(lower-buffer,upper+buffer);
    }
    low.oninput = () => { hi.value = String(Math.max(-low.value,lo.valueAsNumber+step)); show(); };
    high.oninput = () => { lo.value = String(Math.min(-high.value,hi.valueAsNumber-step)); show(); };
    lo.oninput = hi.oninput = rescale;
    rail.append(bar,current,low,high);
    const stretch = value => viewport(Math.min(value,+low.min), Math.max(value,+high.max));
    enableRail(rail,low,high, stretch, () => {
      // The edges are a viewport, not bounds on a trustee's strategy.
      if ((+low.value - +low.min <= step && +low.min > -limit) ||
          (+high.max - +high.value <= step && +high.max < limit)) rescale();
    });
    bounds.after(rail);
    scale.push({lo,hi,low,high,show,markPrice,rescale});
    rescale();
  } else {
    parent.prepend(element('p','Price units unavailable. Use exact ticks.','pool-note'));
  }
  return () => {
    if (levels && (!lo.value || !hi.value || (at && !at.value))) throw new Error('Enter a positive price within the pool’s limits.');
    if (levels && lo.valueAsNumber >= hi.valueAsNumber) throw new Error('Choose two distinct price levels, minimum first.');
    const args = [lo.valueAsNumber, hi.valueAsNumber];
    if (trigger) args.unshift(at.valueAsNumber);
    if (trigger) args.push(directionInput.value === 'true');
    return args;
  };
}

function adjustable(parent, field, info) {
  const s = info.settings;
  const bps = field in limits;
  const centered = field === 'bandWidthTicks';
  const [title,maximum] = bps ? limits[field] : [centered ? 'Range width' : 'Boundary distance', 20000];
  const step = bps ? 1 : s.tickSpacing;
  const min = bps || centered ? step : 0;
  const max = bps ? maximum*100 : Math.floor(maximum/step)*step;
  const row = element('div',null,'pool-adjust');
  const slider = makeSlider(field,title,step);
  slider.min = String(min);
  slider.max = String(max);
  slider.className = 'pool-slider';
  parent.append(row,slider);
  const label = element('span');
  const levels = centered && priceLevels(info);
  if (!bps) row.append(element('span',title));
  if (!bps && !levels) row.append(label);
  const exact = !bps && exactFields(parent,field,false,!!levels);
  const report = levels && rangeReadout(parent,exact,field,levels,true);
  if (levels) parent.append(exact);
  const input = control(bps ? row : exact,bps ? title : title + ' in ticks',field,s[field]/(bps ? 100 : 1));
  if (bps) input.parentElement.append('%');
  input.min = String(min / (bps ? 100 : 1));
  input.max = String(max / (bps ? 100 : 1));
  input.step = bps ? '0.01' : String(step);
  const value = () => bps ? Math.round(input.valueAsNumber*100) : input.valueAsNumber;
  input.oninput = () => {
    const n = value();
    if (input.validity.valid) slider.value = String(n);
    slider.style.setProperty('--fill', (slider.valueAsNumber - min)*100 / (max - min || 1) + '%');
    label.textContent = !input.validity.valid ? '—' : bps ? n / 100 + '%' : widthLabel(n,centered,info);
    if (levels) {
      const {lower,upper} = input.validity.valid ? centeredRange(n,info) : {};
      report(lower,upper);
    }
    slider.setAttribute('aria-valuetext',label.textContent);
  };
  slider.oninput = () => {
    input.value = String(slider.valueAsNumber / (bps ? 100 : 1));
    input.oninput();
  };
  input.oninput();
  return () => {
    if (bps && !input.validity.valid) throw new Error(title + ' must be between 0.01% and ' + maximum + '%, in steps of 0.01%.');
    return value();
  };
}

export function actionFields(parent, method, info, scale) {
  const s = info.settings;
  const { fields } = trusteeMethods[method];
  if (method === 'setRebalanceMode') {
    parent.className = 'pool-inline';
    const mode = control(parent,'Who can run the rules', 'rebalanceMode', s.rebalanceMode, modes.map((name,i) => [name,i]));
    return () => {
      const value = +mode.value;
      if (value === 0 || (value === 1 && s.automationPaused)) return ['setAutomationPaused', [value === 0]];
      return [method, [value]];
    };
  }
  if (['setRebalanceTrigger','setManualRange','setNextRangeLower','setNextRangeUpper'].includes(method)) {
    const read = rangeControl(parent,info,fields,method === 'setRebalanceTrigger',scale);
    return () => [method, read()];
  }
  const reads = fields.map(field => {
    if (field === 'autoCenterEnabled') {
      parent.className = 'pool-inline';
      const label = element('label','Automatic centering');
      const toggle = element('input');
      toggle.type = 'checkbox';
      toggle.setAttribute('role','switch');
      toggle.name = field;
      toggle.checked = s[field];
      label.append(toggle);
      parent.append(label);
      return () => toggle.checked;
    }
    if (field in durations) return timeControl(parent,field,s[field]);
    return adjustable(parent,field,info);
  });
  return () => [method, reads.map(read => read())];
}
