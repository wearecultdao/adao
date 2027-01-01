import { buildEditor } from './trustee-editor.mjs';
import { connectedWallet } from './wallet.mjs';
import { formatCult } from '../lib/vault.mjs';
import { trusteeAccess } from '../lib/trustee-access.mjs';
import { poolSettings, readMarket, simulatePool } from '../lib/trustee.mjs';
import { reviewTransaction } from './transaction.mjs';
import { priceLevels, ticks, formatLevel } from './price-levels.mjs';
import { launch } from '../lib/deployment.mjs';
import { feePreview, positionValue } from '../lib/trustee-fees.mjs';
import { modes, duration, describeAction, element } from './trustee-fields.mjs';

const el = id => document.getElementById(id);
const view = el('pool-view'), link = el('manage'), menu = el('pool-menu');
const status = el('pool-status'), editor = el('pool-editor'), refresh = el('pool-refresh');
const label = p => 'Pool ' + p.label;
function gas(eth) {
  if (eth === undefined) return 'Wallet ETH unavailable';
  if (eth === 0n) return 'Wallet · 0 ETH';
  const amount = eth / 10n ** 12n;
  return 'Wallet · ' + (amount ? formatCult(amount * 10n ** 12n) : '<0.000001') + ' ETH';
}

function positionHighlights(info) {
  const fees = feePreview(info);
  const box = element('div',null,'pool-metric');
  box.id = 'pool-fees';
  if (!info.settings.position) {
    box.textContent = fees.label;
    box.classList.add('empty');
    return box;
  }
  const group = element('div',null,'pool-highlights');
  const identity = element('div',null,'pool-metric');
  identity.id = 'pool-position-id';
  identity.append(element('span','Token ID'),element('strong','#' + info.settings.position));
  if (info.prices?.share != null) {
    const share = info.prices.share.toLocaleString('en-US',{style:'percent',maximumSignificantDigits:4});
    identity.append(element('small','≈ ' + share + ' of active liquidity'));
  }
  const value = positionValue(info);
  const principal = element('div',null,'pool-metric');
  principal.id = 'pool-value';
  principal.append(element('span','Position value'),element('strong',value?.usd ?? (value ? 'USD unavailable' : 'Unavailable')));
  if (value) principal.append(element('small',value.tokens));
  group.append(principal,box,identity);
  if (!fees.rows) {
    box.textContent = fees.label;
    return group;
  }
  box.append(element('span',fees.label));
  if (fees.tokens) {
    box.append(element('strong',fees.usd ?? 'USD unavailable'),element('small',fees.tokens));
  } else box.append(element('strong','Total unavailable'));
  // Keep exact amounts, but show the breakdown only when a combined
  // estimate is missing so a partial amount never looks like the total.
  const list = element('dl');
  for (const [name,amount] of fees.rows) list.append(element('dt',name),element('dd',amount));
  list.hidden = !!fees.tokens;
  box.append(list);
  if (info.fees?.recorded) box.append(element('small',fees.note));
  else if (info.fees?.reserved?.some(amount => amount > 0n)) {
    box.append(element('small',fees.tokens ? 'Includes fees held for distribution.' : fees.note));
  }
  if (fees.intervalEnd) {
    const end = new Date(fees.intervalEnd * 1000);
    const time = element('time','Collection interval ends ' + end.toUTCString() + '.','pool-collection-time');
    time.dateTime = end.toISOString();
    group.append(time);
  }
  return group;
}

function overview(info) {
  const {selected:p,settings:s,block} = info;
  const levels = priceLevels(info);
  const region = el('pool-overview');
  const range = !!s.position;
  // Only a real position or an enabled one-use instruction has bounds to show.
  const showRange = range || s.manualRangeEnabled;
  const rangeLabel = range ? 'Current range' : 'Range preview';
  const inside = range && s.currentTick >= s.lower && s.currentTick < s.upper;
  const position = range ? (inside ? 'In range' : 'Out of range') :
    s.canRebalance ? 'Ready to open' : s.hasIncoming ? 'No open position' : 'Waiting for funds';
  const market = element('div',null,'pool-market');
  const heading = element('h2',p.pair);
  heading.append(element('span',position + (p.listed ? '' : ' · Delisted'),'pool-range-state'));
  market.append(heading);
  if (!launch.includes(p.pool)) market.append(element('p',p.pool,'pool-address'));
  region.replaceChildren(market,positionHighlights(info));
  let conversions;
  if (levels) {
    const {current, spotTick, unit, base, at, dollars} = levels;
    const usd = dollars(current);
    const quote = element('p',null,'pool-quote');
    quote.append(element('strong',formatLevel(current) + ' ' + unit),
      element('span',usd ? '≈ ' + usd + ' per ' + base : 'USD unavailable'));
    market.append(quote);
    const lower = range ? s.lower : s.manualLowerTick;
    const upper = range ? s.upper : s.manualUpperTick;
    if (showRange && lower >= -887272 && upper <= 887272 && upper > lower) {
      const bar = element('div', null, 'pool-rail current');
      if (range) bar.classList.add(inside ? 'in-range' : 'out-of-range');
      const padding = (upper - lower) / 16;
      const start = Math.min(lower,spotTick) - padding, end = Math.max(upper,spotTick) + padding;
      const offset = tick => (end - tick) * 100 / (end - start);
      const line = element('span', null, 'pool-span');
      line.style.left = offset(upper) + '%';
      line.style.right = (100 - offset(lower)) + '%';
      const marker = element('span', null, 'pool-marker');
      marker.style.left = offset(spotTick) + '%';
      bar.setAttribute('aria-hidden', 'true');
      bar.append(line,marker);
      const bounds = element('div',null,'pool-bounds');
      bounds.append(element('span',formatLevel(at(upper))),element('span',rangeLabel),
        element('span',formatLevel(at(lower))));
      market.append(bar,bounds);
      if (usd) market.append(element('p',levels.usdRange(lower,upper),'pool-usd'));
      conversions = levels.span(lower,upper);
      market.append(element('p','Width ' + conversions.width.split(' · ')[0],'pool-width'));
    }
  } else market.append(element('p','Price unavailable.'));
  if (range && !s.manualReady) market.append(element('p','Next rebalance from ' + new Date(s.manualAt*1000).toUTCString() + '.'));
  if (range && s.outOfRangeSince) market.append(element('p','Range check started ' + new Date(s.outOfRangeSince*1000).toUTCString() + '.'));
  const list = el('pool-settings').querySelector('dl');
  list.replaceChildren();
  const detail = (name, value) => list.append(element('dt', name), element('dd', value));
  detail('Pool', p.pool);
  detail('Token 0', p.token0);
  detail('Token 1', p.token1);
  detail('WETH route', BigInt(p.bridge) ? 'Bridge · ' + p.bridge : 'Direct');
  detail('Trustee seat', p.slot + 1);
  detail('Block', block.toLocaleString('en-US'));
  detail('Current tick',s.currentTick);
  if (levels) {
    const grid = Math.floor(s.currentTick / s.tickSpacing) * s.tickSpacing;
    detail('Spot price', formatLevel(levels.current) + ' ' + levels.unit);
    if (conversions) {
      detail(rangeLabel + ' · ' + levels.quote + ' per ' + levels.base, conversions.inverse);
      detail(range ? 'Current width' : 'Preview width', conversions.width);
    }
    if (grid >= -887272) detail('Price at aligned tick ' + grid, formatLevel(levels.at(grid)) + ' ' + levels.unit);
  }
  if (info.prices?.updatedAt) detail('USD reference',new Date(info.prices.updatedAt*1000).toUTCString());
  if (range) {
    detail('Position', '#' + s.position);
    detail('Range in ticks', ticks(s.lower, s.upper));
    detail('Liquidity', s.liquidity);
  }
  detail('Rebalancing', modes[s.rebalanceMode]);
  detail('Automatic centering', s.autoCenterEnabled ? 'On' : 'Off');
  detail('Tick spacing', s.tickSpacing);
  detail('Range width', s.bandWidthTicks + ' ticks');
  detail('Manual range', s.manualLowerTick < s.manualUpperTick ?
    ticks(s.manualLowerTick, s.manualUpperTick) + (s.manualRangeEnabled ? ' · On' : ' · Off') : 'Unset');
  if (s.nextRangeDownSet) detail('Exit below in ticks', ticks(s.nextLowerTickDown, s.nextUpperTickDown));
  if (s.nextRangeUpSet) detail('Exit above in ticks', ticks(s.nextLowerTickUp, s.nextUpperTickUp));
  if (s.rebalanceTriggerEnabled) detail('Trigger in ticks', (s.rebalanceTriggerDirectionUp ? '≥ ' : '≤ ') +
    s.rebalanceTriggerTick + ' → ' + ticks(s.rebalanceTriggerLower, s.rebalanceTriggerUpper));
  detail('Out-of-range wait', duration(s.outOfRangeWait));
  if (s.outOfRangeSince) detail('Observed since', new Date(s.outOfRangeSince * 1000).toUTCString());
  detail('Shared minimum', '24 hours after opening or rebalancing');
  detail('Rule cooldown', duration(s.automationRebalanceCooldown));
  detail('Boundary distance', s.rebalanceHysteresisTicks + ' ticks');
  detail('Fee interval', duration(s.compoundInterval));
  detail('Slippage', s.slippageBps / 100 + '%');
  detail('Price limit', s.priceLimitBps / 100 + '%');
  detail('TWAP deviation', s.twapDeviationBps / 100 + '%');
  detail('TWAP window', duration(s.twapWindowSeconds));
}

export function setupTrustees({ focusOn, onExit, onChange }) {
  let info, owner, settingsEditor, busy, checked = 0, revision = 0, accessRevision = 0, displayBlock = 0;
  function idle() {
    if (!busy) return;
    busy.control.disabled = false;
    busy.control.textContent = busy.label;
    busy = undefined;
  }
  function invalidate() {
    ++revision;
    status.textContent = '';
    idle();
  }
  function discard() {
    info = settingsEditor = undefined;
    el('pool-fields').oninput = null;
    for (const id of ['pool-fields', 'pool-changes', 'pool-position-actions', 'pool-overview']) {
      el(id).replaceChildren();
    }
    el('pool-settings').open = false;
    el('pool-settings').querySelector('dl').replaceChildren();
    editor.hidden = true;
    invalidate();
  }
  function reset() {
    ++accessRevision;
    checked = 0;
    owner = undefined;
    view.hidden = true;
    link.hidden = true;
    menu.replaceChildren();
    el('pool-caption').textContent = '';
    discard();
    discover();
  }
  function allowed(wallet) {
    return wallet?.mainnet && connectedWallet() === wallet;
  }
  function leave() {
    ++accessRevision;
    discard();
    menu.replaceChildren();
    view.hidden = true;
    onExit();
  }
  function showAccess({ pools, eth }, selected) {
    el('pool-caption').textContent = gas(eth);
    menu.replaceChildren();
    if (pools.length === 1 && selected) menu.append(element('span', label(pools[0])));
    else for (const p of pools) {
      const button = element('button', label(p));
      button.setAttribute('aria-pressed', String(p.pool === selected));
      button.onclick = () => { if (p.pool !== info?.selected.pool) load(p.pool); };
      menu.append(button);
    }
  }
  function lostAccess() {
    discard();
    link.hidden = true;
    menu.replaceChildren();
    el('pool-caption').textContent = '';
    if (!view.hidden) status.textContent = 'Pool access couldn’t be verified. Check again.';
  }
  async function discover() {
    const wallet = connectedWallet();
    if (!allowed(wallet)) return;
    const token = ++accessRevision;
    checked = Date.now();
    try {
      const before = !view.hidden && !busy && info;
      const access = await trusteeAccess(wallet.address, undefined,
        before ? ctx => readMarket(ctx, before.selected) : undefined);
      if (token !== accessRevision || !allowed(wallet)) return;
      owner = wallet;
      link.hidden = !access.pools.length;
      if (view.hidden) return;
      if (!access.pools.length) { leave(); return; }
      if (!info) return;
      const current = access.pools.find(p => p.pool === info.selected.pool);
      if (!current || current.slot !== info.selected.slot) {
        discard();
        showAccess(access);
        status.textContent = 'Your pool responsibilities changed. Select a pool.';
      } else {
        showAccess(access, current.pool);
        const { quote, block } = access;
        if (!before || before !== info || busy || block < displayBlock || !quote) return;
        if (current.code !== info.selected.code || current.listed !== info.selected.listed ||
            ['position','liquidity','lower','upper','manualRangeEnabled','manualLowerTick','manualUpperTick']
              .some(key => quote.settings[key] !== info.settings[key])) {
          status.textContent = 'The pool changed. Check again.';
          return;
        }
        const levels = priceLevels(quote);
        if (!levels || editor.querySelector('.pool-rail:active')) return;
        // Leave the instruction snapshot, unsaved values, focus and drag scale intact.
        displayBlock = block;
        const settings = {...info.settings, currentTick:quote.settings.currentTick, manualReady:quote.settings.manualReady};
        overview({...info, block, settings, prices:quote.prices, fees:quote.fees});
        settingsEditor.markPrice(levels);
      }
    } catch {
      if (token === accessRevision && allowed(wallet)) lostAccess();
    }
  }
  function render(data, resume) {
    info = data;
    displayBlock = data.block;
    status.textContent = '';
    showAccess(data, data.selected.pool);
    overview(data);
    settingsEditor = buildEditor(data, { edit:invalidate, requestAction, walletName:owner.name }, resume);
    editor.hidden = false;
  }
  async function load(pool, resume) {
    const wallet = owner;
    if (!allowed(wallet)) return;
    ++accessRevision;
    discard();
    menu.replaceChildren();
    const token = revision;
    checked = Date.now();
    status.textContent = 'Checking pool access…';
    try {
      const data = await poolSettings(wallet.address, pool, undefined, { displayPrices:true });
      if (token !== revision || !allowed(wallet)) return;
      link.hidden = !data.pools.length;
      if (data.state !== 'available') {
        if (!data.pools.length) { leave(); return; }
        showAccess(data);
        status.textContent = 'Select a pool you manage.';
        return;
      }
      render(data, resume);
    } catch {
      if (token === revision) lostAccess();
    }
  }
  function open() {
    if (link.hidden || !allowed(owner)) return;
    el('participation').classList.remove('arrive');
    el('actions').hidden = true;
    view.hidden = false;
    focusOn(el('pool-title'));
    load();
  }
  async function requestAction(request, event, warning) {
    if (!(event instanceof MouseEvent) || !event.isTrusted || event.type !== 'click') return;
    const control = event.currentTarget;
    const wallet = connectedWallet();
    if (!info || view.hidden || busy || owner !== wallet || !allowed(wallet) ||
        !control?.isConnected || control !== event.target || control.disabled || control.closest('[hidden]')) return;
    invalidate();
    const token = revision;
    if (request.error) { status.textContent = request.error; return; }
    busy = { control, label:control.textContent };
    control.disabled = true;
    control.textContent = 'Checking…';
    const before = info;
    const pool = info.selected.pool;
    const current = () => token === revision && !view.hidden && allowed(wallet) &&
      control.isConnected && !control.closest('[hidden]') && control.dataset.method === request.method;
    try {
      const data = await simulatePool(wallet.address, pool, request.method, request.args, before);
      if (!current()) return;
      if (data.state === 'unavailable') { await load(pool); return; }
      if (data.state === 'changed') {
        const saved = settingsEditor.snapshot();
        discard();
        render(data, saved);
        status.textContent = 'The pool changed. Check the refreshed settings.';
        status.scrollIntoView({block:'nearest'});
        return;
      }
      if (data.state === 'simulated') {
        showAccess(data, pool);
        const { selected, action: instruction, settings } = data;
        if (instruction.data !== request.data) throw new Error('Pool instruction changed');
        await reviewTransaction({
          wallet, to: pool, data: instruction.data, stillCurrent:current,
          title: label(selected) + ' · ' + selected.pair + ' · ' + busy.label,
          description: describeAction(instruction, settings, {...before,settings}),
          warning,
          async recheck() {
            if (!current()) return false;
            const next = await simulatePool(wallet.address, pool, instruction.method, instruction.args, data);
            return current() && next.state === 'simulated' && next.action.data === instruction.data;
          },
          onConfirmed() {
            onChange?.();
            if (!view.hidden && allowed(wallet) && info?.selected.pool === pool) {
              return load(pool, settingsEditor.snapshot());
            }
          }
        }, event);
      } else status.textContent = data.error || 'The pool rejected this simulation. Nothing was sent.';
    } catch {
      if (token === revision) status.textContent = 'Couldn’t verify this change. Check the pool again.';
    } finally {
      if (token === revision) {
        idle();
        if (status.textContent) status.scrollIntoView({block:'nearest'});
      }
    }
  }
  link.onclick = open;
  el('pool-back').onclick = leave;
  refresh.onclick = () => load(info?.selected.pool, settingsEditor?.snapshot());
  document.addEventListener('walletchange', () => {
    const wasOpen = !view.hidden;
    reset();
    if (wasOpen) onExit();
  });
  reset();
  return { reset, refresh(force = false) { if (force || Date.now() - checked >= 30000) discover(); } };
}
