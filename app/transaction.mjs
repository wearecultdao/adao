import { connectedWallet, requestWallet } from './wallet.mjs';
import { maintenanceTransaction, preflight, transaction, transactionResult, validHash } from './mainnet.mjs';
import { isAppLocation, safeAvailable } from './site.mjs';

const el = id => document.getElementById('tx-' + id);
const dialog = el('dialog'), submit = el('submit'), close = el('close');
const outstanding = new Map();
// Keep the reviewed payload and progress in this tab only. No wallet history
// is written to storage, and no pending request is automatically resubmitted.
const activity = [];
const pollLimit = 36;
let view, requesting;

function allowed(wallet) {
  return window.self === window.top && isAppLocation(location) &&
    (wallet.name !== 'Safe' || safeAvailable(location));
}

function currentAccount(item) {
  const wallet = connectedWallet();
  return wallet?.mainnet && item.wallet.name === wallet.name &&
    wallet.address.toLowerCase() === item.tx.from.toLowerCase();
}

function valid(item) {
  return view === item && dialog.open && item.wallet === connectedWallet() && allowed(item.wallet);
}

function explorer(item) {
  return item?.wallet.name === 'MetaMask' && validHash(item.hash)
    ? 'https://etherscan.io/tx/' + item.hash : '';
}

function summary(item) {
  const title = item.multiple ? item.keys.length + ' calls' : item.title;
  return item.phase + ' · ' + title;
}

function updateActivity() {
  const items = activity.filter(currentAccount);
  const first = items[0];
  el('activity').hidden = !first;
  const text = first ? summary(first) + (items.length > 1 ? '  +' + (items.length - 1) : '') : '';
  if (el('summary').textContent !== text) el('summary').textContent = text;
  el('open').classList.toggle('problem', !!first?.problem);
  el('open').classList.toggle('included', first?.phase === 'Included');
  const link = el('explorer'), url = explorer(first);
  link.hidden = !url;
  if (url) link.href = url;
  else link.removeAttribute('href');

  const others = view?.sent ? items.filter(item => item !== view) : [];
  el('others').hidden = !others.length;
  const list = el('list');
  if (list.children.length !== others.length) list.replaceChildren();
  others.forEach((item, i) => {
    const button = list.children[i] ?? document.createElement('button');
    button.textContent = summary(item);
    button.onclick = () => { if (currentAccount(item)) show(item); };
    if (!button.parentNode) list.append(button);
  });
}

function canCheck(item) {
  return !!explorer(item) && !item.done;
}

function canResolve(item) {
  return item.sent && !item.done && !item.checking && currentAccount(item) &&
    (item.wallet.name === 'Safe' && item.hash || item.phase === 'Unknown') &&
    item.keys.some(key => outstanding.get(key) === item);
}

function renderStatus(item) {
  const status = el('status');
  if (status.textContent !== item.text) status.textContent = item.text;
  status.classList.toggle('problem', !!item.problem);
  status.classList.toggle('included', item.phase === 'Included');
  const hash = el('hash'), url = explorer(item);
  if (url) {
    if (hash.firstElementChild?.href !== url) {
      const link = document.createElement('a');
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'View on Etherscan ↗';
      hash.replaceChildren(link);
    }
  } else hash.textContent = item.hash ?? '';
  el('notice').hidden = !!item.hash || item.done || item.phase === 'Unknown';
  close.textContent = item.sent ? 'Close' : 'Back';
  submit.hidden = submit.disabled = !item.ready;
  el('recheck').hidden = !canCheck(item);
  el('recheck').disabled = !!item.checking;
  el('recheck').textContent = item.checking ? 'Checking…' : 'Check again';
  el('dismiss').hidden = !item.done;
  el('resolution').hidden = !canResolve(item);
  el('acknowledgement').textContent = item.wallet.name === 'Safe'
    ? 'I checked Safe. This request has executed or been cancelled.'
    : 'I checked MetaMask. This request is no longer pending.';
  el('checked').checked = false;
  el('refresh').disabled = true;
}

function status(item, text, problem = false) {
  item.text = text;
  item.problem = problem;
  if (item.sent) updateActivity();
  if (view === item && dialog.open) renderStatus(item);
}

function show(item) {
  view = item;
  el('title').textContent = item.title;
  const copy = el('description');
  copy.replaceChildren();
  if (Array.isArray(item.description)) {
    item.description.forEach(({title, text}, i) => {
      const heading = document.createElement('h3');
      heading.textContent = (i + 1) + '. ' + title;
      const detail = document.createElement('p');
      detail.textContent = text;
      copy.append(heading, detail);
    });
  } else copy.textContent = item.description;
  el('from').textContent = item.tx?.from ?? item.wallet.address;
  el('to').textContent = item.tx?.to ?? '';
  el('target-label').textContent = item.multiple ? 'Contract · Multicall3' : 'Contract';
  el('details').open = el('others').open = false;
  el('data').textContent = item.data ?? '';
  el('notice').textContent = item.notice ?? '';
  submit.textContent = 'Continue in ' + item.wallet.name;
  renderStatus(item);
  updateActivity();
  if (!dialog.open) dialog.showModal();
  else el('title').focus();
  dialog.scrollTop = 0;
}

document.addEventListener('walletchange', () => {
  if (view && dialog.open) {
    if (view.sent) dialog.close();
    else {
      view.ready = false;
      status(view, 'Your wallet changed. Close this review and check again.', true);
    }
  }
  updateActivity();
});
close.onclick = () => dialog.close();
dialog.addEventListener('close', () => { if (!dialog.open) view = undefined; });
el('open').onclick = () => {
  const item = activity.find(currentAccount);
  if (item && !dialog.open) show(item);
};

// A pending batch also reserves its individual calls.
function release(item) {
  for (const key of item.keys) if (outstanding.get(key) === item) outstanding.delete(key);
}

function forget(item) {
  const index = activity.indexOf(item);
  if (index >= 0) activity.splice(index, 1);
  dialog.close();
  updateActivity();
}

el('dismiss').onclick = () => { if (view?.done) forget(view); };

// A manually cleared reminder is never proof of execution.
el('checked').onchange = () => { el('refresh').disabled = !el('checked').checked; };
el('refresh').onclick = event => {
  if (!event.isTrusted || !dialog.open || el('resolution').hidden || !el('checked').checked ||
      !canResolve(view)) return;
  release(view);
  forget(view);
  document.dispatchEvent(new Event('transactionrefresh'));
};

function finish(item, phase, text, problem = false) {
  item.done = true;
  item.phase = phase;
  item.onConfirmed = undefined;
  release(item);
  status(item, text, problem);
}

// Automatic and manual checks use the same receipt verifier. In particular,
// a Safe queue reference is never an Ethereum hash for this purpose.
async function checkReceipt(item) {
  if (!canCheck(item) || item.checking) return;
  clearTimeout(item.timer);
  item.checking = true;
  if (view === item && dialog.open) renderStatus(item);
  let result;
  try { result = await transactionResult(item.hash, item.tx); }
  catch { /* A failed read provides no evidence of execution or failure. */ }
  item.checking = false;
  if (result?.outcome === 'included') {
    const block = Number(result.receipt.blockNumber);
    const message = 'Included in Ethereum block ' + block + '.';
    const { onConfirmed } = item;
    finish(item, 'Included', message);
    if (item.wallet === connectedWallet()) {
      try { await onConfirmed?.(result.receipt); }
      catch { status(item, message + ' Refresh to check the updated state.'); }
    }
  } else if (result?.outcome === 'reverted') {
    finish(item, 'Failed', 'The transaction reverted on Ethereum. Gas was spent. Check the current state before trying again.', true);
  } else if (++item.checks >= pollLimit) {
    item.phase = 'Unknown';
    status(item, 'Inclusion is still unknown. Check MetaMask or look for the receipt again.', true);
  } else {
    item.phase = result ? 'Pending' : 'Receipt unavailable';
    status(item, result ? 'Pending on Ethereum. Waiting for the receipt…'
      : 'We couldn’t verify the receipt. We’ll check again automatically.', !result);
    item.timer = setTimeout(() => checkReceipt(item), 5000);
  }
}
el('recheck').onclick = () => {
  if (view && dialog.open && currentAccount(view)) void checkReceipt(view);
};

export function reviewTransaction({ wallet, title, description, to, data, maintenance, recheck, onConfirmed }) {
  if (document.getElementById('participation').hidden || dialog.open || !wallet || wallet !== connectedWallet()) return;
  const item = { wallet, recheck, onConfirmed };
  Object.assign(item, { title, description, text: '', checks: 0 });
  try {
    if (!allowed(wallet) || !title || !description || typeof recheck !== 'function') throw new Error();
    const { tx, method, calls = [tx], priced } = maintenance
      ? maintenanceTransaction(wallet, maintenance) : transaction(wallet, to, data);
    const safe = wallet.name === 'Safe';
    item.notice = safe
      ? 'Check the Safe queue first. Other signatures and execution may still be needed. Network fees apply at execution.'
      : 'This is a real transaction. Check the details and gas fee in MetaMask.';
    item.multiple = calls.length > 1;
    if (item.multiple) {
      if (!Array.isArray(description) || description.length !== calls.length) throw new Error('Incomplete review');
      item.description = description.map(({ title, text }) => ({ title, text }));
      item.notice = 'If any call reverts, all changes roll back. Gas can still be spent.' +
        (safe ? ' Check the Safe queue. More signatures may be needed.' : '');
    }
    if (priced || method === 'openAutomatic' || method === 'executeNext') {
      item.notice += ' This price check is time-sensitive. A delay may cause the transaction to fail.';
    }
    item.tx = tx;
    item.data = method + ' · 0 ETH\n' + tx.data;
    if (item.multiple) {
      const parts = calls.map((call, i) => (i + 1) + '. ' + call.to + '\n' + call.data);
      item.data = parts.join('\n\n') + '\n\n' + item.data;
    }
    for (const entry of maintenance ?? []) {
      for (const action of entry.actions ?? []) {
        item.data += '\n\nProposal #' + entry.id + '\n' +
          [action.target, action.signature || 'Raw call', action.data, action.value + ' wei'].join('\n');
        if (action.registration && !action.recipient) {
          item.data += '\nExpected a 32-byte address field. Received ' + (action.data.length - 2) / 2 + ' bytes.';
        }
      }
    }
    item.keys = calls.map(call => [tx.from, call.to, call.data].join('/'));
    const pending = item.keys.map(key => outstanding.get(key)).find(Boolean);
    if (pending) {
      if (currentAccount(pending) && tx.to === pending.tx.to && tx.data === pending.tx.data) return show(pending);
      status(item, 'A selected call is already pending. Check your wallet or choose different actions.', true);
    } else if (requesting) {
      status(item, 'Finish the pending wallet request first.', true);
    } else item.ready = true;
  } catch {
    status(item, 'We couldn’t verify this call. Close and review it again.', true);
  }
  show(item);
}

submit.onclick = async event => {
  const item = view;
  if (!event.isTrusted || !item?.ready || requesting || !valid(item)) return;
  item.ready = false;
  requesting = item;
  status(item, 'Checking again on Ethereum…');
  try {
    const { wallet, tx, recheck, keys } = item;
    await preflight(tx, recheck);
    if (!valid(item)) return;
    const hash = await requestWallet(wallet, tx, () => {
      if (!valid(item) || keys.some(key => outstanding.has(key))) throw new Error();
      item.sent = true;
      item.recheck = undefined;
      if (wallet.name === 'Safe') item.onConfirmed = undefined;
      item.phase = 'Check ' + wallet.name;
      activity.unshift(item);
      for (const key of keys) outstanding.set(key, item);
      status(item, 'Review in ' + wallet.name + '. Closing this window won’t cancel the request.');
    });
    if (!item.sent || !validHash(hash)) throw new Error('Unknown wallet response');
    item.hash = hash;
    if (wallet.name === 'Safe') {
      item.phase = 'Check Safe';
      status(item, 'Safe returned a reference. Check the queue for signatures and execution. Ethereum inclusion is unconfirmed.');
    } else {
      item.data += '\n\nTransaction hash\n' + hash;
      if (view === item) el('data').textContent = item.data;
      item.phase = 'Submitted';
      status(item, 'Submitted. Waiting for inclusion on Ethereum…');
      void checkReceipt(item);
    }
  } catch (error) {
    if (!item.sent) {
      status(item, 'We couldn’t confirm the latest details. Nothing was sent. Close and check again.', true);
    } else if ([4001, 5000].includes(error?.code)) {
      finish(item, 'Declined', 'Request declined in your wallet.');
    } else {
      item.phase = 'Unknown';
      item.onConfirmed = undefined;
      status(item, 'The wallet result is unknown. Check your wallet before trying again.', true);
    }
  } finally {
    requesting = undefined;
  }
};
