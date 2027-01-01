import { connectedWallet, requestWallet } from './wallet.mjs';
import { maintenanceTransaction, preflight, transaction, transactionResult, validHash } from './mainnet.mjs';
import { isAppLocation, safeAvailable } from './site.mjs';
import { governor, vault, delegatee, treasury, launch } from '../lib/deployment.mjs';
import { distributor, governor as legacy } from '../lib/legacy.mjs';
import { multicall } from '../lib/multicall.mjs';

const names = new Map([
  [vault, 'Community vault'], [treasury, 'Treasury'], [governor, 'DAO governor'],
  [legacy, 'Legacy governor'], [delegatee, 'Legacy delegatee'], [distributor, 'dCULT staking pool'],
  [launch[0], 'Pool A'], [launch[1], 'Pool B'], [multicall, 'Multicall3'],
  ['0xf0f9D895aCa5c8678f706FB8216fa22957685A13', 'CULT']
]);

const short = address => address.slice(0, 6) + '…' + address.slice(-4);
// Only abbreviate verified, known destinations. New modules stay fully visible.
const destination = address => names.has(address) ? names.get(address) + ' · ' + short(address) : address;

function writeText(node, text) {
  node.replaceChildren();
  const parts = (text ?? '').split(/(\(?0x[0-9a-f]{4}…[0-9a-f]{4}\)?)/i);
  for (const [index, piece] of parts.entries()) {
    if (index % 2) {
      const id = document.createElement('span');
      id.className = 'identifier';
      id.textContent = piece;
      node.append(id);
    } else node.append(piece);
  }
}

const el = id => document.getElementById('tx-' + id);
const dialog = el('dialog'), submit = el('submit'), close = el('close');
const outstanding = new Map();
// Keep the reviewed payload and progress in this tab only. No wallet history
// is written to storage, and no pending request is automatically resubmitted.
const activity = [];
const receiptIntervalMs = 13_000;
const pollLimit = Math.ceil(180_000 / receiptIntervalMs);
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

function styleStatus(node, item) {
  node.classList.toggle('problem', !!item?.problem);
  node.classList.toggle('included', item?.phase === 'Included');
  node.classList.toggle('failed', item?.phase === 'Failed');
  node.classList.toggle('pending', item?.phase === 'Pending');
}

function updateActivity() {
  const items = activity.filter(currentAccount);
  const first = items[0];
  el('activity').hidden = !first;
  const text = first ? summary(first) : '';
  if (el('summary').textContent !== text) el('summary').textContent = text;
  styleStatus(el('open'), first);
  const link = el('explorer'), url = explorer(first);
  link.hidden = !url;
  if (url) link.href = url;
  else link.removeAttribute('href');

  el('dismiss').hidden = !first?.done;
  const others = items.slice(1);
  el('others').hidden = !others.length;
  el('others').querySelector('summary').textContent = '+' + others.length;
  if (!others.length) el('others').open = false;
  const list = el('list');
  if (list.children.length !== others.length) list.replaceChildren();
  others.forEach((item, i) => {
    const button = list.children[i] ?? document.createElement('button');
    button.textContent = summary(item);
    button.onclick = () => {
      if (!currentAccount(item) || dialog.open) return;
      activity.splice(activity.indexOf(item), 1);
      activity.unshift(item);
      show(item);
    };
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
  dialog.classList.toggle('completed', !!item.done);
  el('review').hidden = !!item.done;
  el('route').hidden = !item.tx || (!!item.sent && !item.direct && !item.approval);
  const status = el('status');
  if (status.textContent !== item.text) status.textContent = item.text;
  styleStatus(status, item);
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
  } else if (item.wallet.name === 'Safe' && item.hash) {
    const reference = document.createElement('span');
    reference.textContent = item.hash;
    hash.replaceChildren('Safe reference', reference);
  } else hash.replaceChildren();
  el('notice').hidden = !item.ready && !(item.direct && !item.sent && !item.problem);
  close.textContent = item.sent ? 'Close' : 'Back';
  close.classList.toggle('primary', !!item.done);
  submit.hidden = submit.disabled = !!item.direct || !item.ready;
  el('recheck').hidden = !canCheck(item);
  el('recheck').disabled = !!item.checking;
  el('recheck').textContent = item.checking ? 'Checking…' : 'Check again';
  el('resolution').hidden = !canResolve(item);
  el('acknowledgement').textContent = item.wallet.name === 'Safe'
    ? 'I checked Safe. This request has executed or been cancelled.'
    : 'I checked MetaMask. This request is no longer pending.';
  el('checked').checked = false;
  el('refresh').disabled = true;
  if (item.done && dialog.open) {
    dialog.scrollTop = 0;
    if (document.activeElement !== close) close.focus({ preventScroll: true });
  }
}

function status(item, text, problem = false) {
  item.text = text;
  item.problem = problem;
  if (item.sent) updateActivity();
  if (view === item && dialog.open) renderStatus(item);
}

function show(item) {
  view = item;
  writeText(el('title'), item.title);
  const copy = el('description');
  copy.replaceChildren();
  const line = (text, name) => {
    const p = document.createElement('p');
    writeText(p, text);
    if (name) p.className = name;
    copy.append(p);
  };
  if (Array.isArray(item.description)) {
    item.description.forEach(({title, text, warning}, i) => {
      const heading = document.createElement('h3');
      heading.textContent = (i + 1) + '. ' + title;
      copy.append(heading);
      line(text);
      if (warning) line(warning, 'note');
      if (item.targets) line(item.targets[i], 'target');
    });
  } else {
    line(item.description);
    if (item.warning) line(item.warning, 'note');
  }
  el('from').textContent = item.tx?.from ?? item.wallet.address;
  el('to').textContent = item.tx?.to ?? '';
  writeText(el('sender'), item.wallet.name + ' · ' + short(el('from').textContent));
  writeText(el('destination'), destination(el('to').textContent));
  el('spender-label').hidden = el('spender').hidden = !item.approval;
  el('spender').textContent = item.approval ? distributor : '';
  el('details').open = el('others').open = false;
  el('data').textContent = item.data ?? '';
  el('notice').textContent = item.notice ?? '';
  el('notice').classList.toggle('note', !!item.risk);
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
  if (dialog.open) dialog.close();
  updateActivity();
  (el('activity').hidden ? document.getElementById('wallet') : el('open')).focus({ preventScroll: true });
}

el('dismiss').onclick = () => {
  const item = activity.find(currentAccount);
  if (item?.done && !dialog.open) forget(item);
};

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

// Wait a full interval even for the first read after the wallet returns a hash.
function waitForReceipt(item, unavailable = false) {
  item.phase = unavailable ? 'Receipt unavailable' : 'Pending';
  status(item, unavailable ? 'We couldn’t verify the receipt. We’ll check again automatically.'
    : 'Pending on Ethereum. Waiting for the receipt…', unavailable);
  item.timer = setTimeout(() => checkReceipt(item), receiptIntervalMs);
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
    finish(item, 'Failed', 'Transaction reverted. Gas was spent.', true);
  } else if (++item.checks >= pollLimit) {
    item.phase = 'Unknown';
    status(item, 'Inclusion is still unknown. Check MetaMask or look for the receipt again.', true);
  } else waitForReceipt(item, !result);
}
el('recheck').onclick = () => {
  if (view && dialog.open && currentAccount(view)) void checkReceipt(view);
};

// A background refresh can never start a wallet request. Only a fresh
// user click on an action button may advance past the in-page review.
const usedClicks = new WeakSet();
export function reviewTransaction({ wallet, title, description, warning, reviewDetails, to, data, maintenance, recheck, onConfirmed, stillCurrent }, event) {
  const direct = event !== undefined;
  if (direct) {
    const button = event?.target?.closest?.('button');
    if (!(event instanceof MouseEvent) || !event.isTrusted || event.type !== 'click' || usedClicks.has(event) ||
        !button?.isConnected || !button.closest('#participation') || button.closest('[hidden]')) return;
    usedClicks.add(event);
  }
  if (document.getElementById('participation').hidden || dialog.open || !wallet || wallet !== connectedWallet()) return;
  const item = { wallet, recheck, onConfirmed };
  Object.assign(item, { title, description, warning, text: '', checks: 0 });
  try {
    if (!allowed(wallet) || !title || !description || typeof recheck !== 'function') throw new Error();
    const { tx, method, calls = [tx], priced } = maintenance
      ? maintenanceTransaction(wallet, maintenance) : transaction(wallet, to, data);
    const safe = wallet.name === 'Safe';
    item.approval = method === 'approve';
    if (direct) {
      if (typeof stillCurrent !== 'function' || !stillCurrent()) throw new Error();
      item.direct = true;
      item.stillCurrent = stillCurrent;
    }
    item.notice = safe
      ? 'Check the Safe queue first. Execution may need more signatures and gas.'
      : 'Check the gas fee in MetaMask.';
    item.multiple = calls.length > 1;
    if (item.multiple) {
      if (!Array.isArray(description) || description.length !== calls.length) throw new Error('Incomplete review');
      item.description = description.map(({ title, text, warning }) => ({ title, text, warning }));
      item.targets = calls.map(call => destination(call.to));
      item.risk = true;
      item.notice = 'If any call reverts, all changes roll back. Gas can still be spent.' +
        (safe ? ' Check the Safe queue. More signatures may be needed.' : '');
    }
    if (priced || method === 'openAutomatic' || method === 'executeNext') {
      item.risk = true;
      item.notice += ' A price change or delay may cause this transaction to fail.';
    }
    item.tx = tx;
    item.data = method + ' · 0 ETH\n' + tx.data;
    if (item.multiple) {
      const parts = calls.map((call, i) => (i + 1) + '. ' + call.to + '\n' + call.data);
      item.data = parts.join('\n\n') + '\n\n' + item.data;
    }
    if (reviewDetails) item.data = reviewDetails + '\n\n' + item.data;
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
  if (direct && item.ready) return send(item);
}

submit.onclick = event => {
  if (event.isTrusted) return send(view);
};

async function send(item) {
  if (!item?.ready || requesting || !valid(item)) return;
  item.ready = false;
  requesting = item;
  status(item, item.direct ? 'Checking on Ethereum…' : 'Checking again on Ethereum…');
  try {
    const { wallet, tx, recheck, keys } = item;
    await preflight(tx, recheck);
    if (!valid(item)) return;
    const hash = await requestWallet(wallet, tx, () => {
      if (!valid(item) || keys.some(key => outstanding.has(key)) ||
          (item.stillCurrent && !item.stillCurrent())) throw new Error();
      item.stillCurrent = undefined;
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
    item.data += '\n\n' + (wallet.name === 'Safe' ? 'Safe reference' : 'Transaction hash') + '\n' + hash;
    if (view === item) el('data').textContent = item.data;
    if (wallet.name === 'Safe') {
      item.phase = 'Check Safe';
      status(item, 'Check the Safe queue for signatures and execution. No Ethereum receipt yet.');
    } else waitForReceipt(item);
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
}
