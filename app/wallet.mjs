import { pairSafe } from './safe.mjs';
import { safeAvailable } from './site.mjs';

const el = id => document.getElementById(id);
const dialog = el('wallet-dialog');
const trigger = el('wallet');
const meta = el('metamask');
const safe = el('safe');
const canPairSafe = () => window.self === window.top && safeAvailable(location);
safe.hidden = !canPairSafe();
const copy = el('copy-code');
const message = el('wallet-message');
const account = el('account');
const network = el('chain');
const quickCopy = el('copy-address');
const dialogCopy = el('copy-account');
let copyTimer;
let announced, active, pairingCode, connected = false;
let closeOnConnect = false;
let wallet;
let request;

export function requestWallet(expected, tx, beforeRequest) {
  const assertCurrent = () => {
    if (!wallet?.mainnet || wallet !== expected || active?.signal.aborted ||
        tx.from.toLowerCase() !== wallet.address.toLowerCase()) throw new Error('Wallet changed');
  };
  assertCurrent();
  return request(tx, () => {
    assertCurrent();
    beforeRequest();
  });
}

export function connectedWallet() {
  return wallet;
}

function publish(next) {
  wallet = next;
  resetCopy();
  quickCopy.hidden = !wallet;
  if (!wallet && connected) {
    // A provider change can leave the next account unresolved for a moment.
    trigger.textContent = 'Checking wallet…';
    el('wallet-info').hidden = true;
    account.textContent = network.textContent = '';
  }
  document.dispatchEvent(new Event('walletchange'));
}

function resetCopy() {
  clearTimeout(copyTimer);
  el('copy-status').textContent = el('copy-help').textContent = '';
  dialogCopy.textContent = 'Copy address';
}

async function copyAddress(event) {
  const selected = wallet;
  if (!selected) return;
  const inDialog = event.currentTarget === dialogCopy;
  resetCopy();
  try {
    await navigator.clipboard.writeText(selected.address);
    if (selected !== wallet || inDialog !== dialog.open) return;
    (inDialog ? dialogCopy : el('copy-status')).textContent = 'Copied';
    copyTimer = setTimeout(resetCopy, 1800);
  } catch {
    if (selected !== wallet || inDialog !== dialog.open || el('participation').hidden || el('tx-dialog').open) return;
    if (!dialog.open) dialog.showModal();
    el('copy-help').textContent = 'Clipboard unavailable. Copy the address above manually.';
    window.getSelection()?.selectAllChildren(account);
  }
}
quickCopy.onclick = dialogCopy.onclick = copyAddress;

window.addEventListener('eip6963:announceProvider', ({ detail }) => {
  if (detail?.info?.rdns === 'io.metamask' && typeof detail.provider?.request === 'function') {
    announced = detail.provider;
  }
});

function findMetaMask() {
  window.dispatchEvent(new Event('eip6963:requestProvider'));
  if (announced) return announced;
  const injected = window.ethereum;
  const wallets = Array.isArray(injected?.providers) ? injected.providers : [injected];
  return wallets.find(p => p?.isMetaMask && typeof p?.request === 'function');
}

function clear(text = '') {
  active?.abort();
  active = pairingCode = request = undefined;
  connected = false;
  closeOnConnect = false;
  trigger.classList.add('connect');
  trigger.textContent = 'Connect wallet';
  el('wallet-title').textContent = 'Wallet.';
  el('wallet-mode').hidden = false;
  el('wallet-options').hidden = false;
  el('pairing').hidden = el('wallet-info').hidden = true;
  account.textContent = network.textContent = '';
  message.textContent = text;
  if (wallet) publish(undefined);
}

function begin(title, status) {
  clear();
  closeOnConnect = true;
  active = new AbortController();
  el('wallet-title').textContent = title;
  el('wallet-options').hidden = true;
  message.textContent = status;
  return active.signal;
}

function display(name, address, description, mainnet = true) {
  connected = true;
  pairingCode = undefined;
  message.textContent = '';
  el('pairing').hidden = true;
  el('wallet-info').hidden = false;
  el('wallet-mode').hidden = true;
  trigger.classList.remove('connect');
  const provider = document.createElement('span');
  provider.textContent = name;
  trigger.replaceChildren(provider, address.slice(0, 6) + '…' + address.slice(-4));
  account.replaceChildren(address.slice(0, 22), document.createElement('wbr'), address.slice(22));
  network.textContent = description;
  publish(Object.freeze({ name, address, mainnet }));
  if (mainnet && closeOnConnect) {
    closeOnConnect = false;
    dialog.close();
  }
}

trigger.onclick = () => {
  safe.hidden = !canPairSafe();
  dialog.showModal();
  if (!connected) findMetaMask();
};
el('close-wallet').onclick = () => dialog.close();
dialog.onclose = () => {
  if (dialog.open) return;
  resetCopy();
  closeOnConnect = false;
  if (!connected) clear();
};
el('forget').onclick = () => {
  clear();
  dialog.close();
};

meta.onclick = async () => {
  const provider = findMetaMask();
  if (!provider) return clear('Open this page in a browser with MetaMask enabled.');
  const signal = begin('MetaMask.', 'Choose an account in MetaMask.');
  let revision = 0;
  async function update(accounts) {
    const version = ++revision;
    const address = accounts?.[0];
    if (!/^0x[0-9a-f]{40}$/i.test(address)) return clear('No account selected.');
    if (wallet) publish(undefined);
    try {
      const chain = await provider.request({ method: 'eth_chainId' });
      if (signal.aborted || version !== revision) return;
      display('MetaMask', address, chain === '0x1' ? 'Ethereum mainnet' : 'Select Ethereum mainnet in MetaMask.', chain === '0x1');
    } catch {
      if (!signal.aborted && version === revision) clear('Couldn’t check the wallet network.');
    }
  }
  try {
    const accounts = await provider.request({ method: 'eth_requestAccounts' });
    if (signal.aborted) return;
    request = async (tx, beforeRequest) => {
      const [chain, current] = await Promise.all([
        provider.request({ method:'eth_chainId' }), provider.request({ method:'eth_accounts' })
      ]);
      if (chain !== '0x1' || current?.[0]?.toLowerCase() !== tx.from.toLowerCase()) throw new Error('Wallet changed');
      beforeRequest();
      return provider.request({ method:'eth_sendTransaction', params:[{ ...tx, chainId:'0x1' }] });
    };
    const changed = async () => {
      const version = ++revision;
      if (wallet) publish(undefined);
      try {
        const selected = await provider.request({ method:'eth_accounts' });
        if (!signal.aborted && version === revision) await update(selected);
      } catch {
        if (!signal.aborted && version === revision) clear('Check your MetaMask account and reconnect.');
      }
    };
    const events = { accountsChanged: update, chainChanged: changed, disconnect: () => clear() };
    for (const [name, handler] of Object.entries(events)) {
      provider.on?.(name, handler);
      signal.addEventListener('abort', () => provider.removeListener?.(name, handler), { once: true });
    }
    await update(accounts);
  } catch (error) {
    if (signal.aborted) return;
    clear(error?.code === 4001 ? 'Connection cancelled.' : 'Couldn’t connect. Check MetaMask and try again.');
  }
};

safe.onclick = async () => {
  if (!canPairSafe()) return;
  const signal = begin('Connect Safe.', 'Preparing a WalletConnect code…');
  const timeout = setTimeout(() => {
    if (!signal.aborted) clear('WalletConnect is taking too long. Try again.');
  }, 25000);
  signal.addEventListener('abort', () => clearTimeout(timeout), { once: true });
  function showCode(uri) {
    if (signal.aborted) return;
    clearTimeout(timeout);
    pairingCode = uri;
    copy.textContent = 'Copy pairing code';
    el('pairing').hidden = !uri;
    message.textContent = uri ? '' : 'Checking the Safe on Ethereum…';
    if (uri) copy.focus();
  }
  try {
    const info = await pairSafe(signal, showCode, () => {
      if (!signal.aborted) clear('The Safe connection ended.');
    });
    if (signal.aborted) return;
    request = info.request;
    el('wallet-title').textContent = 'Safe.';
    display('Safe', info.address, 'Ethereum mainnet · ' + info.threshold + ' of ' + info.count + ' signatures required');
  } catch {
    if (signal.aborted) return;
    if (pairingCode) clear('Pairing cancelled or expired. Start again for a new code.');
    else if (pairingCode === null) clear('Couldn’t confirm the Safe on Ethereum. Check the account and try again.');
    else clear('Couldn’t reach WalletConnect. Please try again.');
  }
};

copy.onclick = async () => {
  if (!pairingCode) return;
  const code = pairingCode;
  try {
    await navigator.clipboard.writeText(code);
    if (pairingCode === code) copy.textContent = 'Copied';
  } catch {
    if (pairingCode === code) message.textContent = 'Allow clipboard access to copy the code.';
  }
};
