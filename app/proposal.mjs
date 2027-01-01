import { getAddress } from '../vendor/abi.mjs';
import { connectedWallet } from './wallet.mjs';
import { reviewTransaction } from './transaction.mjs';
import { governor } from '../lib/treasury.mjs';
import { proposalOptions, simulateProposal, prepareProposal, checkModule, sameProposal } from '../lib/proposer.mjs';
import { draftChoices, shareBps, zero } from './drafts.mjs';
import { short, poolName, wording, ruleCopy, reviewText, categoryName as category, time as date } from '../lib/ballots.mjs';

const el = id => document.getElementById(id);
const link = el('propose');
const nominate = el('nominate');
const view = el('proposal');
const form = el('proposal-form');
const change = el('change');
const input = el('draft-address');
const share = el('draft-share');
const reason = el('draft-reason');
const status = el('draft-status');
const run = el('draft-run');
const review = el('draft-review');
const retry = el('proposal-retry');
const recheck = el('proposal-refresh');
const check = el('draft-check');
const nominationLabel = options => options?.items.some(item => item.action === 0)
  ? 'Nominate a module' : 'Check compatibility';

// Do not redraw a live form (or lose focus) just because the block advanced.
// Only compare fields used for eligibility and time-sensitive instructions.
function formState(options) {
  return JSON.stringify([options.nomination, options.slot, notice(options),
    options.items, options.missingModules, options.items.map(item => item.nextPartialExitAt > options.timestamp)]);
}

function notice({ opensAt, nextNoticeAt, closesAt, timestamp, full, needsFinalization }) {
  if (needsFinalization) return 'Finalize pending decisions under Maintain before nominating.';
  if (full) return 'The registry is full. A place must open before a new nomination.';
  if (opensAt > timestamp) return 'Nominations open on ' + date(opensAt) + '.';
  if (closesAt > timestamp) return 'No nomination slot remains for this wallet in the current round.';
  if (nextNoticeAt > timestamp) return 'The next round can be announced on ' + date(nextNoticeAt) + '.';
  return 'Choose Maintain → Announce a proposal round. Nominations open seven days later.';
}

function showCheck(result) {
  if (result.state !== 'compatible') {
    status.textContent = result.reason;
    return;
  }
  const title = document.createElement('h2');
  title.textContent = 'Interface checks passed · ' + category(result.category);
  const note = document.createElement('p');
  note.textContent = 'No nomination was submitted. Review the strategy and custody of funds separately.';
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = 'Details';
  const info = document.createElement('code');
  info.textContent = ['Block ' + result.block.toLocaleString('en-US'), 'Module · ' + result.recipient,
    'Owner · ' + result.owner, 'Vault · ' + result.vault, 'Staking destination · ' + result.stakingDestination,
    'Runtime code hash · ' + result.moduleCode].join('\n');
  details.append(summary, info);
  review.append(title, note, details);
  review.hidden = false;
}

function display({ id, draft, method, block }) {
  const { question, summary: impact, detail } = wording(draft);
  const line = (element, value) => {
    const node = document.createElement(element);
    node.textContent = value;
    review.append(node);
  };
  if (draft.action === 0) {
    line('h2', 'Nominate ' + poolName(draft.recipient) + (draft.listed === false ? ' again' : ''));
    line('p', category(draft.category) + ' funding · dCULT holders would vote on registration.');
    line('p', 'Verify the strategy and fund flows separately.');
  } else {
    line('h2', question);
    if (impact) line('p', impact);
  }
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = 'Details';
  const effect = document.createElement('p');
  effect.textContent = detail;
  const rule = document.createElement('p');
  rule.textContent = ruleCopy(draft);
  const code = document.createElement('code');
  const args = [draft.recipient];
  if (draft.action === 0 || draft.action === 1) args.push(draft.action === 0);
  if (draft.exitBps) args.push(draft.exitBps);
  if (draft.trustee) args.push(draft.trustee.slot, draft.trustee.next);
  if (draft.interval) args[0] = draft.interval;
  args.push(JSON.stringify(draft.description));
  code.textContent = 'Estimated proposal #' + id + ' · Block ' + block.toLocaleString('en-US') +
    '\n' + governor + '\n' + method + '(' + args.join(', ') + ')';
  if (draft.moduleCode) code.textContent += '\nRuntime code hash · ' + draft.moduleCode;
  details.append(summary, effect, rule, code);
  review.append(details);
  review.hidden = false;
}

export function setupProposing({ focusOn, onExit, onChange }) {
  let revision = 0, scan = 0, options, owner, choices, checked;
  let entry = link;
  const runLabel = () => choices?.[change.value]?.checkOnly ? 'Check compatibility' :
    choices?.[change.value]?.item.action === 0 ? 'Review nomination' : 'Review proposal';
  function invalidate() {
    ++revision;
    review.replaceChildren();
    review.hidden = recheck.hidden = true;
    run.hidden = false;
    run.disabled = check.disabled = false;
    check.textContent = 'Check compatibility';
    run.textContent = runLabel();
    status.textContent = '';
  }
  function reset() {
    ++scan;
    invalidate();
    form.reset();
    change.replaceChildren();
    view.hidden = form.hidden = retry.hidden = link.hidden = nominate.hidden = true;
    owner = options = choices = checked = undefined;
  }
  function select() {
    invalidate();
    const selection = choices[change.value];
    check.hidden = !selection || selection.item.action !== 0 || !!selection.checkOnly;
    el('draft-fields').hidden = el('draft-submit').hidden = !selection;
    if (!selection) return;
    const { item, clear, checkOnly } = selection;
    reason.closest('label').hidden = !!checkOnly;
    const { action, trustee, minBps, recipient } = item;
    const custom = action === 0 && !recipient;
    const ask = custom || (!!trustee && !clear);
    el('draft-address-label').hidden = !ask;
    el('draft-address-label').firstChild.textContent = custom ? 'Module address' : 'New trustee address';
    input.required = ask;
    input.value = '';
    share.required = !!minBps;
    share.value = '';
    el('draft-share-label').hidden = !minBps;
    share.placeholder = minBps ? minBps / 100 + ' to 10' : '';
    reason.value = '';
    const context = [];
    if (checkOnly) context.push(notice(options), 'This check won’t submit a nomination.');
    else if (custom) context.push('Enter a deployed Ethereum module. The DAO votes on registration.');
    else if (recipient !== zero) context.push(recipient + (item.listed === false ? ' · Delisted' : ''));
    if (trustee) {
      context.push(trustee.previous === zero ? 'This seat is vacant.' : 'Current trustee · ' + trustee.previous);
      context.push('Other seat, unchanged · ' + (trustee.other === zero ? 'Vacant' : trustee.other));
    }
    if (action === 6) context.push('Current wait · ' + item.currentInterval / 86400 + ' days');
    if (minBps) context.push('From ' + minBps / 100 + '% to 10%, in steps of 0.01%.');
    if (item.nextPartialExitAt > options.timestamp) context.push('If approved, execution must wait until ' + date(item.nextPartialExitAt) + '.');
    if (item.exitBps === 10000) context.push('A full exit permanently retires the module.');
    el('draft-context').textContent = context.join('\n');
  }
  function show(preserve = false) {
    const nominating = entry === nominate;
    const previous = preserve && choices?.[change.value];
    const draft = previous && { address:input.value, share:share.value, reason:reason.value };
    choices = draftChoices(options.items.filter(item => (item.action === 0) === nominating));
    const checkOnly = nominating && options.nomination && !choices.length;
    // This local read is separate from all transaction templates. Never
    // create an actionable listing draft while admission is closed.
    if (checkOnly) choices.push({label:'Check compatibility',checkOnly:true,item:{action:0,recipient:''}});
    el('proposal-title').textContent = nominating ? nominationLabel(options) + '.' : 'Propose.';
    const label = form.querySelector('label[for=change]');
    change.hidden = label.hidden = nominating && choices.length <= 1;
    label.textContent = nominating ? 'Which module?' : 'What would you like to change?';
    change.replaceChildren();
    if (!nominating) change.add(new Option('Choose a change',''));
    choices.forEach(({ label, minimum }, i) => {
      if (i && minimum !== choices[i - 1].minimum) change.append(document.createElement('hr'));
      const custom = nominating && !choices[i].item.recipient;
      change.append(new Option(custom ? 'Enter a module address' : label, String(i)));
    });
    // Never carry a draft to a different pool, trustee seat or exit type.
    // The empty recipient stays the same across check-only and open rounds.
    const index = previous ? choices.findIndex(choice => !!choice.clear === !!previous.clear &&
      JSON.stringify(choice.item) === JSON.stringify(previous.item)) : -1;
    if (index >= 0) change.value = String(index);
    else if (nominating && choices.length) change.value = String(Math.max(0,choices.findIndex(c => !c.item.recipient)));
    else if (!preserve && choices.length === 1) change.value = '0';
    form.hidden = !choices.length;
    select();
    if (index >= 0) {
      input.value = draft.address;
      share.value = draft.share;
      reason.value = draft.reason;
    }
    if (form.hidden) status.textContent = 'No proposals are available for this wallet right now.';
    const role = nominating && options.nomination ? ' · Nomination trustee' : '';
    el('proposal-mode').textContent = short(owner.address) + role +
      (checkOnly ? '' : ' · The Ethereum RPC provider can read your draft when you review it.');
    if (options.missingModules.length) {
      status.textContent = 'Some module actions could not be checked.';
      recheck.hidden = false;
    }
  }
  async function discover(background = false) {
    const wallet = connectedWallet();
    if (!wallet?.mainnet) return;
    const version = ++scan;
    retry.hidden = true;
    if (!view.hidden && !background) {
      invalidate();
      form.hidden = true;
      status.textContent = 'Checking this proposal round…';
    }
    try {
      const result = await proposalOptions(wallet.address);
      if (scan !== version || connectedWallet() !== wallet) return;
      const changed = !options || formState(options) !== formState(result);
      owner = wallet;
      options = result;
      checked = Date.now();
      link.hidden = !options.items.some(item => item.action !== 0);
      nominate.firstChild.textContent = nominationLabel(options);
      nominate.hidden = !options.nomination;
      if (!view.hidden && (changed || form.hidden)) show(true);
    } catch {
      if (scan !== version || connectedWallet() !== wallet) return;
      checked = 0;
      link.hidden = nominate.hidden = true;
      retry.hidden = !view.hidden;
      if (!view.hidden) {
        invalidate();
        form.hidden = true;
        status.textContent = 'We couldn’t verify this round.';
        recheck.hidden = false;
      }
    }
  }
  function open(source = link) {
    if (!view.hidden || source.hidden || !options || owner !== connectedWallet()) return;
    entry = source;
    el('own-nominations').hidden = source !== nominate;
    el('participation').classList.remove('arrive');
    el('actions').hidden = true;
    view.hidden = false;
    el('proposal-title').textContent = entry === nominate ? nominationLabel(options) + '.' : 'Propose.';
    if (Date.now() - checked >= 30000) discover();
    else show();
    focusOn(el('proposal-title'));
  }
  change.onchange = select;
  for (const field of [input, share, reason]) field.oninput = invalidate;
  form.onsubmit = async event => {
    event.preventDefault();
    const wallet = connectedWallet();
    if (!wallet?.mainnet || owner !== wallet || form.hidden || view.hidden || run.disabled || !choices[change.value]) return;
    invalidate();
    const version = revision;
    const current = () => revision === version && !view.hidden && !form.hidden && connectedWallet() === wallet;
    const { item, clear, checkOnly } = choices[change.value];
    const draft = { ...item, description: reason.value.trim() };
    if (draft.minBps) {
      draft.exitBps = shareBps(share.value, draft.minBps);
      if (!draft.exitBps) {
        status.textContent = 'Enter a percentage from ' + draft.minBps / 100 + ' to 10 with up to two decimal places.';
        return;
      }
    }
    try {
      if (!draft.recipient) draft.recipient = getAddress(input.value.trim());
      if (draft.trustee) draft.trustee = { ...item.trustee, next: clear ? zero : getAddress(input.value.trim()) };
    } catch {
      status.textContent = 'Enter a valid Ethereum address.';
      return;
    }
    if (draft.trustee && !clear && draft.trustee.next === zero) {
      status.textContent = draft.trustee.previous === zero ? 'Enter a nonzero trustee address.'
        : 'Enter a nonzero trustee address or choose Remove to clear this seat.';
      return;
    }
    if (checkOnly || (item.action === 0 && event.submitter === check)) {
      run.disabled = check.disabled = true;
      const control = checkOnly ? run : check;
      control.textContent = 'Checking…';
      try {
        const result = await checkModule(wallet.address, draft.recipient);
        if (current()) showCheck(result);
      } catch {
        if (current()) status.textContent = 'Couldn’t verify this module. Check the address and try again.';
      } finally {
        if (current()) {
          run.disabled = check.disabled = false;
          check.textContent = 'Check compatibility';
          run.textContent = runLabel();
        }
      }
      return;
    }
    const request = prepareProposal(options.items, draft);
    if (!request) {
      status.textContent = draft.action !== 0 ? 'This address can’t take that role.'
        : 'Choose an eligible, unlisted module.';
      return;
    }
    run.disabled = check.disabled = true;
    run.textContent = 'Checking…';
    try {
      const result = await simulateProposal(wallet.address, draft);
      if (!current()) return;
      if (result.state === 'simulated' && result.data === request.data) {
        display(result);
        const title = draft.action === 0 ? 'Nominate a module' : 'Propose a change';
        const description = [
          'Open a seven-day vote.', reviewText(result.draft),
          draft.description ? 'Public description · ' + JSON.stringify(draft.description) : 'No description.'
        ].join('\n');
        reviewTransaction({
          wallet, title, description, to: governor, data: result.data,
          async recheck() {
            if (!current()) return false;
            const next = await simulateProposal(wallet.address, draft);
            return current() && sameProposal(result, next);
          },
          onConfirmed() {
            if (connectedWallet() !== wallet) return;
            onChange();
            checked = 0;
            if (!view.hidden) {
              if (!current()) return;
              reset();
              onExit(entry.id);
            }
            discover();
          }
        });
      } else {
        status.textContent = result.reason ?? 'This proposal is unavailable. Check the details or refresh the round.';
        recheck.hidden = false;
        if (!result.reason) await discover(true);
      }
    } catch {
      if (version !== revision) return;
      status.textContent = 'We couldn’t verify this proposal. Nothing was sent.';
      recheck.hidden = false;
    } finally {
      if (version === revision) {
        run.disabled = check.disabled = false;
        run.textContent = runLabel();
      }
    }
  };
  link.onclick = () => open(link);
  nominate.onclick = () => open(nominate);
  retry.onclick = recheck.onclick = () => discover();
  el('proposal-back').onclick = () => {
    invalidate();
    form.reset();
    choices = undefined;
    view.hidden = true;
    onExit(entry.id);
    if (Date.now() - checked >= 30000) discover();
  };
  document.addEventListener('walletchange', () => {
    const wasOpen = !view.hidden;
    reset();
    if (wasOpen) onExit(entry.id);
    discover();
  });
  reset();
  return { reset, open, refresh(force = false) {
    if (force || !checked || Date.now() - checked >= 30000) return discover(true);
  } };
}
