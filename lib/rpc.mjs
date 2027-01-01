import { activationBlock } from './deployment.mjs';

const providers = [
  'https://ethereum-rpc.publicnode.com',
  'https://eth-mainnet.public.blastapi.io'
];

function quantity(hex) {
  if (typeof hex !== 'string' || !/^0x(0|[1-9a-f][0-9a-f]*)$/i.test(hex) ||
      !Number.isSafeInteger(Number(hex))) throw new Error('Missing or invalid quantity');
  return Number(hex);
}

export class Revert extends Error {}
export class ProofError extends Error {}
export function missingProof(error) {
  return error instanceof ProofError || (error instanceof AggregateError && error.errors.some(missingProof));
}

async function snapshot(url, fetchImpl, checks) {
  const signal = AbortSignal.timeout(7500);
  let sequence = 0;
  async function rpc(method, params) {
    const id = ++sequence;
    const response = await fetchImpl(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }), signal
    });
    if (!response.ok) throw new Error('RPC unavailable');
    const reply = await response.json();
    if (reply?.jsonrpc !== '2.0' || reply.id !== id) throw new Error('Invalid RPC response');
    if ('error' in reply) {
      const error = reply.error;
      if (error?.code === 3 || /execution reverted/i.test(error?.message)) throw new Revert();
      throw new Error('RPC error');
    }
    if (reply.result === null && method === 'eth_getTransactionReceipt') return null;
    if (reply.result == null) throw new Error('Missing result');
    return reply.result;
  }

  const header = tag => rpc('eth_getBlockByNumber', [tag, false]);
  const [chain, head] = await Promise.all([rpc('eth_chainId', []), header('latest')]);
  if (quantity(chain) !== 1) throw new Error('Wrong chain');
  const block = quantity(head.number);
  const timestamp = quantity(head.timestamp);
  const age = Date.now() / 1000 - timestamp;
  if (block < activationBlock || age > 180 || age < -60 || !/^0x[0-9a-f]{64}$/i.test(head.hash)) {
    throw new Error('Invalid or stale Ethereum block');
  }

  const call = (to, data, from) => rpc('eth_call', [{ to, data, from }, head.number]);
  const code = async address => {
    const raw = await rpc('eth_getCode', [address, head.number]);
    if (typeof raw !== 'string' || !/^0x(?:[0-9a-f]{2})*$/i.test(raw)) throw new Error('Invalid runtime code');
    return raw;
  };
  const callAt = (to, data, height) => {
    if (!Number.isSafeInteger(height) || height < 0 || height > block) throw new Error('Invalid history block');
    return rpc('eth_call', [{ to, data }, '0x' + height.toString(16)]);
  };
  const simulateBlocks = blockStateCalls => rpc('eth_simulateV1', [{ blockStateCalls }, head.number]);
  const proof = async (address, slots, tag) => {
    try {
      return await rpc('eth_getProof', [address, slots, tag]);
    } catch (cause) {
      throw new ProofError('Historical Ethereum proof unavailable', { cause });
    }
  };
  const logs = (address, topics, blockNumber) => {
    if (!Number.isSafeInteger(blockNumber) || blockNumber < 0 || blockNumber > block) throw new Error('Invalid event block');
    const tag = '0x' + blockNumber.toString(16);
    return rpc('eth_getLogs', [{ address, topics, fromBlock: tag, toBlock: tag }]);
  };
  const receipt = hash => rpc('eth_getTransactionReceipt', [hash]);
  const transaction = hash => rpc('eth_getTransactionByHash', [hash]);
  const context = { receipt, transaction, call, code, callAt, block, timestamp, simulateBlocks, header, proof, logs };
  const names = Object.keys(checks);
  const reads = await Promise.allSettled(names.map(name => checks[name](context)));
  const pinned = await header(head.number);
  if (pinned.hash !== head.hash || quantity(pinned.number) !== block) throw new Error('Block changed');

  const result = { block, timestamp, missing: [] };
  reads.forEach((read, i) => {
    if (read.status === 'fulfilled') result[names[i]] = read.value;
    else {
      result.missing.push(names[i]);
      if (missingProof(read.reason)) (result.missingProofs ??= []).push(names[i]);
    }
  });
  if (result.missing.length === names.length) {
    throw (reads.find(read => missingProof(read.reason)) ?? reads[0]).reason;
  }
  return result;
}

export async function readMainnet(checks, fetchImpl = fetch) {
  // Restart from a fresh block on fallback. Never merge partial snapshots.
  let partial;
  const failures = [];
  for (const url of providers) {
    try {
      const data = await snapshot(url, fetchImpl, checks);
      if (!data.missing.length) return data;
      if (!partial || data.missing.length < partial.missing.length) partial = data;
    } catch (error) {
      failures.push(error);
    }
  }
  if (partial) return partial;
  throw new AggregateError(failures, 'Ethereum check unavailable');
}
