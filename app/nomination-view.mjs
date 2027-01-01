import { governor } from '../lib/treasury.mjs';
import { connectedWallet } from './wallet.mjs';
import { reviewTransaction } from './transaction.mjs';
import { cancelableNominations, simulateCancellation } from '../lib/nomination-cancel.mjs';
import { time } from '../lib/ballots.mjs';

const el = id => document.getElementById(id);
// Authorship survives a trustee handover. Keep the direct shortcut available
// even when the wallet can no longer open the nomination form.
const shortcut = { list: el('cancel-nominations'), retry: el('nomination-retry'), message: el('nomination-status') };
const inline = { list: el('active-nominations'), retry: el('active-nomination-retry'), message: el('active-nomination-status') };
const views = [shortcut, inline];
const same = (item, next) => next?.id === item.id && next.recipient === item.recipient && next.closesAt === item.closesAt;
const consequence = 'Cancellation permanently ends this vote. The module stays deployed.';

export function setupNominations({ onChange }) {
  let owner, displayed, checked = 0, scan = 0, revision = 0;
  function reset() {
    ++scan;
    ++revision;
    checked = 0;
    owner = displayed = undefined;
    for (const { list, retry, message } of views) {
      list.replaceChildren();
      message.hidden = list.hidden = retry.hidden = true;
    }
  }
  function render(view, wallet, items) {
    const { list, retry, message } = view;
    retry.hidden = !!items;
    list.hidden = !items?.length;
    list.replaceChildren();
    for (const item of items ?? []) {
      const button = document.createElement('button');
      button.textContent = 'Cancel nomination #' + item.id;
      button.setAttribute('aria-haspopup', 'dialog');
      if (view === inline) {
        const title = document.createElement('h2');
        title.textContent = 'Your nomination';
        list.append(title);
      } else {
        button.append(el('nominate').querySelector('svg').cloneNode(true));
      }
      const terms = document.createElement('p');
      terms.id = list.id + '-terms-' + item.id;
      terms.textContent = 'Module · ' + item.recipient + '\nVoting ends ' + time(item.closesAt) + '.\n' + consequence;
      button.setAttribute('aria-describedby', terms.id);
      button.onclick = event => cancel(wallet, item, button, message, event);
      list.append(terms, button);
    }
  }
  async function refresh(force = false) {
    const wallet = connectedWallet();
    if (!wallet?.mainnet || (!force && Date.now() - checked < 30000)) return;
    const version = ++scan;
    const items = await cancelableNominations(wallet.address).catch(() => undefined);
    if (scan !== version || connectedWallet() !== wallet) return;
    checked = Date.now();
    // Preserve keyboard focus and a pending review during background checks.
    if (owner === wallet && items && displayed?.length === items.length &&
        items.every((item, i) => same(item, displayed[i]))) return;
    owner = wallet;
    displayed = items;
    for (const view of views) render(view, wallet, items);
  }

  async function cancel(wallet, item, button, message, event) {
    const available = () => owner === wallet && wallet === connectedWallet() &&
      button.isConnected && !button.closest('[hidden]');
    if (!event.isTrusted || button.disabled || !available()) return;
    const version = ++revision;
    const current = () => version === revision && available();
    for (const view of views) view.message.hidden = true;
    button.disabled = true;
    message.hidden = false;
    message.textContent = 'Checking nomination…';
    try {
      const result = await simulateCancellation(wallet.address, item.id);
      if (!current()) return;
      if (!same(item, result)) {
        message.textContent = 'This nomination is no longer available.';
        return refresh(true);
      }
      message.hidden = true;
      await reviewTransaction({
        wallet, to: governor, data: result.data, title: 'Cancel nomination #' + item.id,
        description: consequence + '\nModule · ' + item.recipient, stillCurrent: current,
        async recheck() {
          if (!current()) return false;
          const next = await simulateCancellation(wallet.address, item.id);
          return current() && same(item, next) && next.data === result.data;
        },
        onConfirmed() {
          if (wallet !== connectedWallet()) return;
          reset();
          onChange();
          return refresh(true);
        }
      }, event);
    } catch {
      if (!current()) return;
      message.textContent = 'Couldn’t verify the nomination. Nothing was sent.';
    } finally {
      button.disabled = false;
      if (version === revision && !available()) message.hidden = true;
    }
  }

  for (const { retry } of views) retry.onclick = () => refresh(true);
  document.addEventListener('walletchange', () => {
    reset();
    refresh();
  });
  return { reset, refresh };
}
