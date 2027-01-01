import { trusteeMethods, conflictsWithDraft, targetRange } from '../lib/trustee-rules.mjs';
import { poolInstruction } from '../lib/trustee.mjs';
import { actionFields, describeAction, describePosition, element, methodLabel, modes, limits, durations, duration } from './trustee-fields.mjs';
import { priceLevels, widthLabel, formatLevel, ticks } from './price-levels.mjs';

const el = id => document.getElementById('pool-' + id);
const activation = {
  setNextRangeLower: 'nextRangeDownSet',
  setNextRangeUpper: 'nextRangeUpSet',
  setRebalanceTrigger: 'rebalanceTriggerEnabled'
};
const onOff = value => value ? 'On' : 'Off';
const note = text => element('p', text, 'pool-note');

function button(text, click, cls) {
  const control = element('button', text, cls);
  control.type = 'button';
  control.onclick = click;
  return control;
}

// One row per contract call. The three swap limits share a setter, so encode
// their current values alongside edits while listing only actual differences.
export function difference(s, method, args, info) {
  const levels = priceLevels(info);
  const range = levels?.range ?? ticks;
  const fields = trusteeMethods[method].fields;
  const [a,b,c,up] = args;
  if (method === 'setSettings') return fields.flatMap((key,i) => s[key] === args[i] ? [] :
    [limits[key][0] + ' · ' + s[key]/100 + '% → ' + args[i]/100 + '%']).join('\n');
  const before = s[fields[0]];
  if (method === 'setRebalanceMode' || method === 'setAutomationPaused') {
    const mode = method === 'setAutomationPaused' ? (a ? 0 : 1) : a;
    return 'Rebalancing · ' + modes[s.rebalanceMode] + ' → ' + modes[mode];
  }
  if (method === 'setAutoCenterEnabled') return 'Automatic centering · ' + onOff(before) + ' → ' + onOff(a);
  if (method === 'setRebalanceTrigger') {
    const rule = (at,lo,hi,direction) => levels ?
      (direction ? '≤ ' : '≥ ') + formatLevel(levels.at(at)) + ', ' + range(lo,hi) :
      (direction ? '≥ ' : '≤ ') + at + ', ticks ' + ticks(lo,hi);
    const old = s.rebalanceTriggerEnabled ? rule(...fields.map(k => s[k])) : 'Off';
    return 'Trigger · ' + old + ' → ' + rule(a,b,c,up);
  }
  if (method === 'setManualRange' || activation[method]) {
    const active = activation[method] ? s[activation[method]] : before < s[fields[1]];
    const old = active ? range(before, s[fields[1]]) : 'Unset';
    return (method === 'setManualRange' ? 'Manual range' : methodLabel(method,s,info)) + ' · ' + old + ' → ' + range(a,b);
  }
  const value = fields[0] in durations ? duration : n => widthLabel(n,method === 'setBandWidthTicks',info);
  return methodLabel(method,s,info) + ' · ' + value(before) + ' → ' + value(a);
}

function actionLabel({ method, args:[value] }, info) {
  switch (method) {
    case 'setAutomationPaused': return value ? 'Pause rules' : 'Resume trustee rules';
    case 'setRebalanceMode': return value === 2 ? 'Allow public rebalancing' : 'Limit rules to trustees';
    case 'setAutoCenterEnabled': return value ? 'Enable centering' : 'Disable centering';
    case 'setBandWidthTicks': return 'Set range width';
    case 'setManualRange': return 'Save manual range';
    case 'setNextRangeLower':
    case 'setNextRangeUpper': return 'Set range on exit ' +
      ((method === 'setNextRangeLower') === !!priceLevels(info) ? 'above' : 'below');
    case 'setRebalanceTrigger': return 'Set trigger';
    case 'setAutomationRebalanceCooldown': return 'Set rule cooldown';
    case 'setOutOfRangeWait': return value ? 'Set out-of-range wait' : 'Remove wait';
    case 'setRebalanceHysteresisTicks': return 'Set boundary distance';
    case 'setSettings': return 'Set swap limits';
    case 'setTwapWindow': return 'Set TWAP window';
    case 'setCompoundInterval': return 'Set fee interval';
  }
}

export function buildEditor(info, { edit, requestAction, walletName }, resume) {
  const { selected, settings:s, methods } = info;
  const fields = el('fields'), changes = el('changes'), position = el('position-actions');
  const entries = [], guards = [], rangeScale = [];
  const identity = [selected.pool, selected.slot, selected.code, selected.listed].join('/');
  if (resume?.identity !== identity) resume = undefined;
  let drafts = [];

  function section(parent,name,title) {
    const body = element('div',null,'pool-section');
    body.id = 'pool-' + name;
    body.setAttribute('role','group');
    body.setAttribute('aria-label',title);
    parent.append(body);
    return body;
  }
  function group(parent, title, cls) {
    const box = element('div', null, cls);
    if (title) box.append(element('h3', title));
    parent.append(box);
    return box;
  }
  function fold(parent, id, title) {
    const box = element('details',null,'pool-subgroup');
    box.id = 'pool-' + id;
    box.append(element('summary',title));
    parent.append(box);
    return box;
  }
  const savedOnly = 'This action uses the saved pool settings. Draft changes are excluded.';
  function direct(parent, method, text, args = []) {
    if (!methods.includes(method)) return;
    const blocked = () => conflictsWithDraft(s, method, drafts);
    const request = poolInstruction(s, method, args);
    const control = button(text, event => {
      if (!blocked()) requestAction(request, event, drafts.length ? savedOnly : '');
    }, 'pool-direct');
    control.dataset.method = method;
    const description = parent === position ? '' : describeAction(request, s, info);
    const details = description && note(description);
    if (details) {
      details.id = 'pool-description-' + method;
      parent.append(details);
    }
    control.setAttribute('aria-describedby', details?.id ?? 'pool-position-terms');
    parent.append(control);
    guards.push(() => {
      control.hidden = blocked();
      if (details) {
        details.hidden = control.hidden;
        details.textContent = description + (drafts.length ? ' ' + savedOnly : '');
      }
    });
  }

  function field(parent, key, title, suggestion = false) {
    if (!methods.includes(key)) return;
    const box = group(parent, title, 'pool-setting');
    const heading = box.querySelector('h3');
    let state, initialState;
    if (heading) {
      heading.id = 'pool-heading-' + key;
      box.setAttribute('role','group');
      box.setAttribute('aria-labelledby',heading.id);
      initialState = suggestion ? 'Not set' : key === 'setManualRange' ?
        (s.manualRangeEnabled ? 'Enabled once' : 'Saved') : 'Active';
      state = element('span',initialState,'pool-range-state');
      heading.append(state);
    }
    const inputs = element('div');
    box.append(inputs);
    const read = actionFields(inputs, key, info, rangeScale);
    const controls = [...inputs.querySelectorAll('[name]')];
    const values = () => controls.map(control => control.type === 'checkbox' ? control.checked : control.value);
    const original = values();
    const stored = trusteeMethods[key].fields.map(k => s[k]);
    if (activation[key]) stored.push(s[activation[key]]);
    const baseline = JSON.stringify(stored);
    const previous = resume?.drafts.find(d => d.key === key && d.baseline === baseline);
    let explicit = !!previous?.explicit;
    let use;
    if (suggestion) {
      use = button(key === 'setRebalanceTrigger' ? 'Draft this trigger' : 'Draft this range', () => { explicit = true; update(); }, 'pool-suggest');
      box.append(use);
    }
    function fill(raw) {
      for (const [i, control] of controls.entries()) {
        if (control.type === 'checkbox') control.checked = raw[i];
        else control.value = raw[i];
      }
      for (const control of controls) control.oninput?.();
    }
    if (previous) fill(previous.values);
    entries.push(() => {
      const raw = values();
      const changed = explicit || raw.some((v,i) => v !== original[i]);
      if (state) state.textContent = initialState;
      if (use) use.hidden = changed;
      if (!changed) return;
      const draft = { key, baseline, values:raw, explicit, undo() {
        fill(original);
        explicit = false;
        update();
        const focus = [...box.querySelectorAll('input,select,summary')].find(node => node.getClientRects().length);
        focus?.focus({preventScroll:true});
        (box.getClientRects().length ? box : box.closest('details'))?.scrollIntoView({block:'center'});
      } };
      try {
        const [method,args] = read();
        // A different choice of time units can express the same duration.
        const active = !activation[method] || s[activation[method]];
        if (active && trusteeMethods[method].fields.every((field,i) => args[i] === s[field])) return;
        if (state) state.textContent = 'Draft';
        const request = poolInstruction(s, method, args);
        if (request.error) return { ...draft, error:request.error };
        return { ...draft, request, summary:difference(s, method, args, info) };
      } catch (error) {
        if (state) state.textContent = 'Check prices';
        return { ...draft, error:error.message };
      }
    });
    return box;
  }

  function update(invalidate = true) {
    if (invalidate) edit();
    drafts = entries.map(read => read()).filter(Boolean);
    guards.forEach(check => check());
    jump.hidden = !drafts.length;
    jump.textContent = drafts.length === 1 ? 'Your change ↓' : 'Your changes (' + drafts.length + ') ↓';
    changes.hidden = !drafts.length;
    changes.replaceChildren();
    if (!drafts.length) return;
    changes.append(note('Pool ' + selected.label + ' · ' + selected.pair +
      (drafts.some(d => d.request) ? ' · Check and sign each change in ' + walletName + '.' : '') +
      (drafts.length > 1 ? ' The other changes stay here as drafts.' : '')));
    for (const draft of drafts) {
      const { key, request, summary, error } = draft;
      const row = element('div', null, 'pool-change');
      const message = element('p', error ? methodLabel(key,s,info) + ' · ' + error : summary);
      if (error) message.setAttribute('role', 'alert');
      const actions = element('div');
      const undo = button('Undo', draft.undo);
      undo.setAttribute('aria-label', 'Undo ' + methodLabel(key,s,info));
      actions.append(undo);
      if (request) {
        message.id = 'pool-change-' + key;
        if (['setSettings','setRebalanceMode','setManualRange','setBandWidthTicks','setNextRangeLower',
            'setNextRangeUpper','setRebalanceTrigger','setAutomationRebalanceCooldown'].includes(key) ||
            (key === 'setOutOfRangeWait' && s.outOfRangeSince)) {
          message.append(element('small',describeAction(request, s, info)));
        }
        const submit = button(actionLabel(request, info), event => requestAction(request, event), 'primary');
        submit.dataset.method = request.method;
        submit.setAttribute('aria-describedby', message.id);
        actions.append(submit);
      }
      row.append(message, actions);
      changes.append(row);
    }
  }

  // A saved manual range must be enabled separately. Make a centered fallback
  // explicit before either action, including the first opening.
  const target = targetRange(s);
  const centered = target.source === 'center';
  if (methods.includes('executeRebalance')) {
    const terms = note(describePosition(target, s, info));
    terms.id = 'pool-position-terms';
    const warning = note(savedOnly);
    position.append(terms, warning);
    guards.push(() => { warning.hidden = !drafts.length; });
  }
  direct(position, 'executeRebalance', centered ? (s.position ? 'Rebalance to center' : 'Open centered position')
    : methodLabel('executeRebalance',s,info));
  direct(position, 'performUpkeep', methodLabel('performUpkeep',s,info));
  guards.push(() => { position.hidden = !position.querySelector('button:not([hidden])'); });
  const ranges = section(fields,'ranges','Strategy');
  const saved = s.manualLowerTick < s.manualUpperTick;
  const manual = field(ranges,'setManualRange','Manual range',!saved);
  if (manual) {
    if (!saved) manual.append(note('Save the range first, then enable it for one use.'));
    direct(manual,'setManualRangeEnabled',s.manualRangeEnabled ? 'Disable manual range' : 'Enable saved range once',
      [!s.manualRangeEnabled]);
  }
  const trigger = section(ranges,'trigger','Rebalance trigger');
  field(trigger,'setRebalanceTrigger','Rebalance trigger',!s.rebalanceTriggerEnabled);
  direct(trigger,'clearRebalanceTrigger','Clear trigger');
  const presets = section(ranges,'presets','Next ranges');
  presets.append(element('h3','Next ranges'));
  const pair = group(presets,null,'pool-presets');
  const exits = ['setNextRangeLower','setNextRangeUpper'];
  if (priceLevels(info)) exits.reverse();
  for (const [i,key] of exits.entries()) {
    field(pair,key,i ? 'Exit above' : 'Exit below',!s[activation[key]]);
  }
  direct(presets,'clearNextRanges','Clear both presets');

  const automation = section(fields,'automation','Automation settings');
  const rules = section(automation,'rules','Automation');
  rules.append(element('h3','Automation'));
  field(rules,'setRebalanceMode');
  field(rules,'setAutoCenterEnabled');
  field(rules,'setBandWidthTicks');
  const timing = fold(rules,'timing','Timing & boundaries');
  field(timing,'setAutomationRebalanceCooldown');
  field(timing,'setOutOfRangeWait');
  field(timing,'setRebalanceHysteresisTicks');

  const swaps = section(automation,'swaps','Swaps & fees');
  swaps.append(element('h3','Swaps & fees'));
  field(swaps,'setSettings');
  field(swaps,'setTwapWindow');
  field(swaps,'setCompoundInterval');
  for (const box of fields.querySelectorAll('details')) {
    if (resume?.open?.includes(box.id)) box.open = true;
  }

  const jump = button('', () => {
    changes.scrollIntoView({block:'center'});
    (changes.querySelector('[data-method]') ?? changes.querySelector('button'))?.focus({preventScroll:true});
  }, 'pool-jump');
  jump.setAttribute('aria-controls',changes.id);
  fields.append(jump);
  // An input that was in view can be covered when the first draft reveals
  // the sticky shortcut. Never shift a slider under a dragging finger.
  function keepVisible(field) {
    if (!field.matches('input[type=number],select')) return;
    requestAnimationFrame(() => {
      if (!jump.hidden && field === document.activeElement &&
          field.getBoundingClientRect().bottom + 6 > jump.getBoundingClientRect().top) {
        field.scrollIntoView({block:'center'});
      }
    });
  }
  for (const section of [ranges,automation]) section.addEventListener('focusin', event => keepVisible(event.target));
  fields.oninput = event => { update(); keepVisible(event.target); };
  update(false);
  function markPrice(levels) {
    for (const range of rangeScale) range.markPrice(levels);
    const slider = rangeScale[0]?.low;
    if (slider && (-levels.spotTick < +slider.min || -levels.spotTick > +slider.max)) rangeScale[0].rescale();
  }
  return { markPrice, snapshot: () => ({identity, open:[...fields.querySelectorAll('details[open]')].map(box => box.id),
    drafts:drafts.map(({key, baseline, values, explicit}) => ({key, baseline, values, explicit}))}) };
}
