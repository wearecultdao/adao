import { decode, encode } from '../lib/multicall.mjs';
import { readMainnet } from '../lib/rpc.mjs';
import { safeProjectId } from './site.mjs';

let client;

function pairingProject() {
  const id = safeProjectId(location);
  if (!id || window.self !== window.top) throw new Error('Safe is unavailable here.');
  return id;
}

async function init(projectId) {
  const { SignClient } = await import('../vendor/walletconnect.mjs');
  const memory = new Map();
  return SignClient.init({
    projectId, logger: 'silent', telemetryEnabled: false,
    metadata: {
      name: 'A DAO', description: 'Participation on Ethereum mainnet',
      url: location.origin, icons: []
    },
    storage: {
      getKeys: async () => [...memory.keys()],
      getEntries: async () => [...memory.entries()],
      getItem: async key => memory.get(key),
      setItem: async (key, value) => { memory.set(key, value); },
      removeItem: async key => { memory.delete(key); }
    }
  });
}

export function mainnetAccount(namespaces) {
  const accounts = Object.values(namespaces).flatMap(ns => ns.accounts ?? []);
  const eth = [...new Set(accounts.filter(a => /^eip155:1:0x[0-9a-f]{40}$/i.test(a)))];
  if (eth.length !== 1) throw new Error('Select one Ethereum account in Safe.');
  return eth[0].split(':')[2];
}

// Safe announces its current chain and account as the session opens.
// Keep the verified account only while those notifications still match it.
export function matchesSafe(address, { name, data }) {
  if (name === 'chainChanged') return [1, '1', '0x1', 'eip155:1'].includes(data);
  if (name === 'accountsChanged') {
    return Array.isArray(data) && data.length === 1 && typeof data[0] === 'string' &&
      data[0].replace(/^eip155:1:/, '').toLowerCase() === address.toLowerCase();
  }
  return true;
}

export async function safeDetails({ call }, address) {
  const [ownersRaw, thresholdRaw] = await Promise.all([
    call(address, encode('getOwners()')),
    call(address, encode('getThreshold()'))
  ]);
  const [owners] = decode(['address[]'], ownersRaw);
  const [threshold] = decode(['uint256'], thresholdRaw);
  if (!threshold || threshold > owners.length || new Set(owners).size !== owners.length) {
    throw new Error('Invalid Safe threshold');
  }
  return { threshold: Number(threshold), count: owners.length };
}

export function checkSafeSession(session, address) {
  const account = 'eip155:1:' + address.toLowerCase();
  const allowed = Object.entries(session.namespaces).some(([key, ns]) =>
    ['eip155', 'eip155:1'].includes(key) && ns.methods?.includes('eth_sendTransaction') &&
    ns.accounts?.some(value => value.toLowerCase() === account));
  if (!allowed || !Number.isSafeInteger(session.expiry) || session.expiry * 1000 <= Date.now() ||
      mainnetAccount(session.namespaces).toLowerCase() !== address.toLowerCase()) {
    throw new Error('Reconnect Safe on Ethereum.');
  }
}

// A result may identify a Safe proposal. It never proves on-chain execution.
export function safeRequest(client, topic, address, tx, beforeRequest) {
  const session = client.session.get(topic);
  checkSafeSession(session, address);
  if (session.topic !== topic || tx.from.toLowerCase() !== address.toLowerCase()) throw new Error('Safe changed');
  beforeRequest();
  return client.request({ topic, chainId: 'eip155:1',
    request: { method: 'eth_sendTransaction', params: [{ ...tx }] } });
}

export async function pairSafe(signal, showCode, ended) {
  const projectId = pairingProject();
  client ??= init(projectId).catch(error => { client = null; throw error; });
  const wc = await client;
  signal.throwIfAborted();
  if (pairingProject() !== projectId) throw new Error('Safe connection changed.');
  // Safe emits chainChanged on approval. Only request mainnet transactions.
  const { uri, approval } = await wc.connect({
    requiredNamespaces: {
      eip155: { chains: ['eip155:1'], methods: ['eth_sendTransaction'], events: ['chainChanged', 'accountsChanged'] }
    }
  });
  if (!uri?.startsWith('wc:')) throw new Error('Pairing unavailable');
  const pairing = uri.slice(3, uri.indexOf('@'));
  const cancel = () => wc.core.pairing.disconnect({ topic: pairing }).catch(() => {});
  const pending = approval();
  if (!signal.aborted) {
    signal.addEventListener('abort', cancel, { once: true });
    showCode(uri);
  } else cancel();
  const session = await pending.finally(() => signal.removeEventListener('abort', cancel));
  const { topic } = session;
  const disconnect = () => wc.disconnect({ topic, reason: { code: 6000, message: 'Disconnected' } }).catch(() => {});
  let address;
  const finish = ({ topic: source }) => {
    if (source === topic) ended();
  };
  const listeners = {
    session_delete: finish,
    session_expire: finish,
    session_event: ({ topic: source, params }) => {
      if (source === topic && !matchesSafe(address, params.event)) ended();
    },
    session_update: ({ topic: source, params }) => {
      if (source !== topic) return;
      try {
        checkSafeSession({ ...session, namespaces: params.namespaces }, address);
        return;
      } catch { /* The updated session has no unambiguous Ethereum account. */ }
      ended();
    }
  };
  const stop = () => {
    for (const [event, listener] of Object.entries(listeners)) wc.off(event, listener);
    disconnect();
  };
  try {
    signal.throwIfAborted();
    address = mainnetAccount(session.namespaces);
    checkSafeSession(session, address);
    for (const [event, listener] of Object.entries(listeners)) wc.on(event, listener);
    signal.addEventListener('abort', stop, { once: true });
    showCode(null);
    const { safe } = await readMainnet({ safe: ctx => safeDetails(ctx, address) });
    signal.throwIfAborted();
    return { address, ...safe, async request(tx, beforeRequest) {
      signal.throwIfAborted();
      const { fresh } = await readMainnet({ fresh: ctx => safeDetails(ctx, address) });
      signal.throwIfAborted();
      if (pairingProject() !== projectId || fresh.threshold !== safe.threshold || fresh.count !== safe.count) {
        throw new Error('Safe changed');
      }
      return safeRequest(wc, topic, address, tx, beforeRequest);
    } };
  } catch (error) {
    if (!signal.aborted) {
      signal.removeEventListener('abort', stop);
      stop();
    }
    throw error;
  }
}
