import { governor } from '../lib/treasury.mjs';
import { connectedWallet } from './wallet.mjs';
import { reviewTransaction } from './transaction.mjs';
import { cancelableNominations, simulateCancellation } from '../lib/nomination-cancel.mjs';
import { short, time } from '../lib/ballots.mjs';

const el = id => document.getElementById(id);
// Authorship survives a trustee handover. Keep the direct shortcut available
// even when the wallet can no longer open the nomination form.
const shortcut = { list: el('cancel-nominations'), retry: el('nomination-retry'), message: el('nomination-status') };
const inline = { list: el('active-nominations'), retry: el('active-nomination-retry'), message: el('active-nomination-status') };
const views = [shortcut, inline];
const same = (item, next) => next?.id === item.id && next.recipient === item.recipient && next.closesAt === item.closesAt;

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
      if (view === inline) {
        const title = document.createElement('h2');
        const address = document.createElement('span');
        address.textContent = short(item.recipient);
        title.append('Your nomination · ', address);
        const deadline = document.createElement('p');
        deadline.textContent = 'Voting ends on ' + time(item.closesAt) + '.';
        list.append(title, deadline);
      } else {
        button.append(el('nominate').querySelector('svg').cloneNode(true));
      }
      button.onclick = () => reviewCancellation(wallet, item, button, message);
      list.append(button);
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

  async function reviewCancellation(wallet, item, button, message) {
    const available = () => owner === wallet && wallet === connectedWallet() &&
      button.isConnected && !button.closest('[hidden]');
    if (button.disabled || !available()) return;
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
      reviewTransaction({
        wallet, to: governor, data: result.data, title: 'Cancel nomination #' + item.id,
        description: 'End this vote and withdraw your nomination. The module stays deployed. This cannot be undone.\nModule · ' + item.recipient,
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
      });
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
