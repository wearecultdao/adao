import { connectedWallet } from './wallet.mjs';
import { reviewTransaction } from './transaction.mjs';
import { formatCult } from '../lib/vault.mjs';
import { sameHolderStep } from '../lib/holder.mjs';
import { parseAmount, holderChoices, walletState, walletSimulation } from '../lib/personal.mjs';

const el = id => document.getElementById(id);
const view = el('staking');
const status = el('holder-state');
const form = el('holder-form');
const input = el('amount');
const error = el('holder-error');
const run = el('holder-run');
const hint = el('holder-hint');
const options = [...form.querySelectorAll('[data-choice]')];
function quantity(raw, symbol) {
  const value = formatCult(raw);
  // A full-precision amount may span the entire line on a narrow phone.
  return value + (value.length > 18 ? ' ' : '\u00a0') + symbol;
}
const cult = raw => quantity(raw, 'CULT');
const dcult = raw => quantity(raw, 'dCULT');

// Only the balance hint is compact. Max, simulations and reviews use the original amount.
const compactBalance = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });
const smallBalance = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 });
function balanceHint(raw) {
  if (raw > 0n && raw < 10n ** 14n) return '<0.0001\u00a0CULT';
  const exact = formatCult(raw).replaceAll(',', '');
  const display = (raw < 10n ** 18n ? smallBalance : compactBalance).format(exact);
  return (display === exact ? '' : '≈') + display + '\u00a0CULT';
}

const messages = {
  balance: 'Your wallet balance changed. Check the amount.',
  stake: 'Your available stake changed. Check the amount.',
  tax: 'The pool transfer would be taxed. This action is unavailable.',
  approval: 'CULT approval would fail.',
  reverted: 'The staking contract rejected this call.'
};

const labels = {
  reset: 'Clear approval', approve: 'Approve CULT', stake: 'Stake', unstake: 'Unstake', claim: 'Claim rewards'
};

function nextStep(action, amount, allowance) {
  if (action !== 'stake' || amount <= allowance) return action;
  return allowance ? 'reset' : 'approve';
}

function transactionCopy({ next, before, amount, rewards }) {
  const reward = rewards ? ' Your wallet also receives an estimated ' + cult(rewards) + ' in rewards.' : '';
  switch (next.step) {
    case 'reset':
      return { title: 'Clear approval', description: 'Lower the spending limit for the dCULT staking pool from ' +
        cult(before.allowance) + ' to ' + cult(0n) + '. Approve ' + cult(amount) + ' and stake in separate steps.' };
    case 'approve':
      return { title: 'Approve CULT', description: 'Allow the dCULT staking pool to spend exactly ' +
        cult(amount) + ' from your wallet. Confirm staking separately.' };
    case 'stake':
      return { title: 'Stake CULT', description: 'Stake ' + cult(amount) + ' from your wallet and receive ' + dcult(amount) + '.' + reward };
    case 'unstake':
      return { title: 'Unstake CULT', description: 'Return ' + dcult(amount) + ' to the pool and receive ' + cult(amount) + ' in your wallet.' + reward };
    case 'claim':
      return { title: 'Claim rewards', description: 'Receive an estimated ' + cult(rewards) + ' in your wallet. Your stake stays at ' + cult(before.staked) + '.' };
  }
}

export function setupStaking({ focusOn, onHolder, onExit, onChange }) {
  const link = el('personal');
  const retry = el('wallet-retry');
  let verified, checked = 0, discovery = 0;

  function remember(wallet, data) {
    const choices = holderChoices(data);
    verified = { wallet, data };
    checked = Date.now();
    retry.hidden = true;
    link.hidden = !choices.length;
    link.setAttribute('aria-description', options.filter(option => choices.includes(option.dataset.choice))
      .map(option => option.textContent).join(', '));
    // A wallet can have voting power without any redeemable stake.
    onHolder(data);
  }
  function unavailable() {
    verified = undefined;
    link.hidden = true;
    retry.hidden = false;
    onHolder();
  }

  // The public page stays independent of the wallet. Only reveal a personal
  // action once a read for the current network and account has completed.
  async function discover() {
    const token = ++discovery;
    const wallet = connectedWallet();
    retry.hidden = true;
    if (!wallet?.mainnet) {
      link.hidden = true;
      return;
    }
    try {
      const data = await walletState(wallet.address);
      if (token !== discovery || connectedWallet() !== wallet) return;
      remember(wallet, data);
    } catch {
      if (token !== discovery) return;
      unavailable();
    }
  }
  retry.onclick = discover;
  let revision = 0, action, state, approval;
  function updateButton() {
    let amount = 0n;
    if (action === 'stake') {
      try { amount = parseAmount(input.value); } catch { /* Validate on click. */ }
    }
    const step = nextStep(action, amount, state?.allowance ?? 0n);
    run.textContent = labels[step] ?? labels.stake;
    run.dataset.step = step ?? '';
    hint.textContent = step === 'reset'
      ? 'Clear the dCULT staking pool’s ' + cult(state.allowance) + ' approval first. Approve ' + cult(amount) + ' and stake separately.'
      : step === 'approve'
        ? 'Allow the dCULT staking pool to spend exactly ' + cult(amount) + '. Stake separately.'
        : '';
    hint.hidden = !hint.textContent;
  }
  function invalidate() {
    ++revision;
    approval = undefined;
    error.textContent = '';
    input.removeAttribute('aria-invalid');
    run.disabled = false;
    updateButton();
  }
  function select(next) {
    const choices = holderChoices(state);
    if (!choices.includes(next)) return;
    action = next;
    input.value = '';
    invalidate();
    for (const option of options) {
      option.hidden = !choices.includes(option.dataset.choice);
      option.setAttribute('aria-pressed', String(option.dataset.choice === action));
    }
    form.hidden = false;
    el('holder-amount').hidden = action === 'claim';
    el('amount-label').textContent = action === 'stake' ? 'CULT to stake' : 'CULT to unstake';
    el('holder-balance').textContent = action === 'claim'
      ? balanceHint(state.pending) + ' pending'
      : action === 'stake' ? balanceHint(state.balance) + ' in your wallet' : balanceHint(state.available) + ' available';
  }
  async function load(cached, confirmed) {
    invalidate();
    const token = revision;
    const wallet = connectedWallet();
    form.hidden = el('holder-retry').hidden = true;
    if (!wallet?.mainnet) return;
    status.textContent = 'Checking your stake…';
    try {
      const holder = cached ?? await walletState(wallet.address);
      if (revision !== token || wallet !== connectedWallet()) return;
      if (!cached) remember(wallet, holder);
      state = holder;
      const choices = holderChoices(state);
      if (!choices.length) {
        close();
        onExit();
        return;
      }
      status.textContent = '';
      select(choices.includes(action) ? action : choices[0]);
      if (confirmed?.approval && action === 'stake') {
        input.value = formatCult(confirmed.amount).replaceAll(',', '');
        updateButton();
        if (holder.allowance >= confirmed.amount) {
          status.textContent = 'Approval confirmed.';
        } else if (holder.allowance === 0n && confirmed.next.step === 'reset') {
          status.textContent = 'Approval cleared.';
        } else {
          status.textContent = 'The pool allowance is still too low. Check your wallet before continuing.';
          return;
        }
        // Never advance to another wallet request without a new click.
      }
    } catch {
      if (revision !== token) return;
      unavailable();
      status.textContent = 'We couldn’t check your wallet on Ethereum.';
      el('holder-retry').hidden = false;
    }
  }

  function open() {
    if (link.hidden || !verified || verified.wallet !== connectedWallet()) return;
    ++discovery;
    el('participation').classList.remove('arrive');
    el('actions').hidden = el('detail').hidden = true;
    view.hidden = false;
    action = undefined;
    load(Date.now() - checked < 30000 ? verified.data : undefined);
    focusOn(el('staking-title'));
  }
  function close() {
    invalidate();
    view.hidden = true;
    input.value = '';
    state = undefined;
  }
  link.onclick = open;
  discover();
  el('holder-back').onclick = () => { close(); onExit(); };
  el('holder-retry').onclick = () => load();
  document.addEventListener('walletchange', () => {
    verified = undefined;
    link.hidden = true;
    if (!view.hidden) {
      close();
      onExit();
    }
    discover();
  });
  for (const option of options) option.onclick = () => {
    if (view.hidden || form.hidden || option.hidden) return;
    status.textContent = '';
    select(option.dataset.choice);
  };
  input.oninput = () => { status.textContent = ''; invalidate(); };
  el('max').onclick = () => {
    input.value = formatCult(action === 'stake' ? state.balance : state.available).replaceAll(',', '');
    input.oninput();
    input.focus();
    // Keep the leading digits visible on narrow screens. Never round the input.
    if (input.scrollWidth > input.clientWidth) {
      input.setSelectionRange(0, 0);
      input.scrollLeft = 0;
    }
  };
  // Enter in the amount field must not initiate a wallet request.
  form.onsubmit = event => event.preventDefault();
  run.onclick = async event => {
    if (!event.isTrusted || form.hidden || view.hidden || run.disabled ||
        !holderChoices(state).includes(action) || document.querySelector('dialog[open]')) return;
    const wallet = connectedWallet();
    if (!wallet?.mainnet || wallet !== verified?.wallet) return;
    const expected = run.dataset.step;
    const entered = input.value;
    status.textContent = '';
    invalidate();
    let amount = 0n;
    try {
      if (action !== 'claim') amount = parseAmount(entered);
      if (action === 'stake' && amount > state.balance) throw new Error('That’s more CULT than this wallet holds.');
      if (action === 'unstake' && amount > state.available) throw new Error('That’s more CULT than you can unstake.');
    } catch (problem) {
      input.setAttribute('aria-invalid', 'true');
      error.textContent = problem.message;
      input.focus();
      return;
    }
    if (expected !== run.dataset.step) return;
    const token = revision;
    const current = () => token === revision && wallet === connectedWallet() &&
      !view.hidden && !form.hidden && input.value === entered;
    run.disabled = true;
    run.textContent = 'Checking…';
    try {
      const simulation = await walletSimulation(wallet.address, action, amount);
      if (!current()) return;
      if (!holderChoices(simulation.before).includes(action)) {
        await load();
        return;
      }
      if (simulation.state !== 'available') {
        error.textContent = simulation.state === 'empty' ? 'There are no rewards to claim right now.' : messages[simulation.reason];
        return;
      }
      // A changed allowance must never turn a click into a different call.
      if (simulation.next.step !== expected ||
          (simulation.approval && simulation.before.allowance !== state.allowance) ||
          simulation.before.staked !== state.staked || simulation.rewards < state.pending) {
        remember(wallet, simulation.before);
        await load(simulation.before);
        if (!view.hidden && wallet === connectedWallet()) {
          input.value = entered;
          updateButton();
          status.textContent = 'Your balance or approval changed. Check the next step.';
        }
        return;
      }
      approval = simulation.approval ? simulation : undefined;
      const { to, data } = simulation.next;
      await reviewTransaction({
        wallet, to, data, ...transactionCopy(simulation), stillCurrent: current,
        async recheck() {
          if (!current()) return false;
          const fresh = await walletSimulation(wallet.address, simulation.action, amount);
          if (!current()) return false;
          if (sameHolderStep(simulation, fresh)) return true;
          await load();
          return false;
        },
        onConfirmed() {
          if (wallet !== connectedWallet()) return;
          if (!simulation.approval) onChange?.();
          checked = 0;
          if (view.hidden) return discover();
          return load(undefined, current() ? simulation : undefined);
        }
      }, event);
    } catch {
      if (current()) error.textContent = 'We couldn’t verify the result on Ethereum. Nothing was sent.';
    } finally {
      if (revision === token) {
        run.disabled = false;
        updateButton();
      }
    }
  };
  async function refreshOpen() {
    const wallet = connectedWallet();
    if (!wallet?.mainnet || form.hidden || run.disabled) return;
    const token = revision;
    const scan = ++discovery;
    checked = Date.now();
    const data = await walletState(wallet.address).catch(() => undefined);
    if (view.hidden || token !== revision || scan !== discovery || wallet !== connectedWallet() ||
        run.disabled || document.querySelector('dialog[open]')) return;
    if (!data) {
      unavailable();
      invalidate();
      form.hidden = true;
      status.textContent = 'We couldn’t check your wallet on Ethereum.';
      el('holder-retry').hidden = false;
      return;
    }
    remember(wallet, data);
    if (Object.keys(data).every(key => key === 'block' || data[key] === state[key])) return;
    // Only keep the entered amount while the same action stays available.
    const entered = input.value;
    const previous = action;
    await load(data);
    if (!view.hidden && !form.hidden && previous === action && action !== 'claim') {
      input.value = entered;
      updateButton();
    }
  }
  return {
    open,
    recheck() {
      if (view.hidden) return discover();
      // Read the actual allowance before showing any next approval step.
      return load(undefined, approval);
    },
    refresh(force = false) {
      if (force || Date.now() - checked >= 30000) return view.hidden ? discover() : force ? load() : refreshOpen();
    },
    reset() {
      close();
      verified = undefined;
      link.hidden = true;
      discover();
    }
  };
}
