import { governor, registry } from './deployment.mjs';
export { governor };
import { AbiCoder, encodeRlp, id as hash, keccak256 } from '../vendor/abi.mjs';
import { aggregate, encode, decode } from './multicall.mjs';
import { treasury } from './vault.mjs';
import { finalization } from './finalization.mjs';

const pair = '0x5281E311734869C64ca60eF047fd87759397EFe6';
const dcult = '0x2d77B594B9BBaED03221F7c63Af8C4307432daF1';
const cult = '0xf0f9D895aCa5c8678f706FB8216fa22957685A13';
const weth = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
const history = '0x0000F90827F1C53a10cb7A02335B175320002935';
const priceType = '(bytes,bytes,bytes[],bytes[],bytes[])';
export const snapshotType = '(bytes,(bytes,bytes[],bytes[])[],bytes[])';
const abi = AbiCoder.defaultAbiCoder();
const tag = n => '0x' + n.toString(16);
const slot = n => '0x' + n.toString(16).padStart(64, '0');
const uint = raw => decode(['uint256'], raw)[0];
const bool = raw => decode(['bool'], raw)[0];

function check(ok) {
  if (!ok) throw new Error('Incomplete Treasury check');
}

function number(n) {
  check(Number.isSafeInteger(Number(n)) && Number(n) >= 0);
  return Number(n);
}

export function calldata(name, types, values) {
  const signature = name + '(' + types.join(',') + ')';
  return hash(signature).slice(0, 10) + abi.encode(types, values).slice(2);
}

// Rebuild the canonical execution header. A new or missing header field must
// fail validation rather than silently produce an unusable Ethereum proof.
function rawHeader(h) {
  const quantity = value => {
    const digits = BigInt(value).toString(16);
    if (digits === '0') return '0x';
    return (digits.length % 2 ? '0x0' : '0x') + digits;
  };
  const raw = encodeRlp([
    h.parentHash, h.sha3Uncles, h.miner, h.stateRoot, h.transactionsRoot, h.receiptsRoot,
    h.logsBloom, quantity(h.difficulty), quantity(h.number), quantity(h.gasLimit),
    quantity(h.gasUsed), quantity(h.timestamp), h.extraData, h.mixHash, h.nonce,
    quantity(h.baseFeePerGas), h.withdrawalsRoot, quantity(h.blobGasUsed),
    quantity(h.excessBlobGas), h.parentBeaconBlockRoot, h.requestsHash
  ]);
  check(keccak256(raw) === h.hash.toLowerCase());
  return raw;
}

async function evidence(ctx, target, keys, block) {
  const [header, proof] = await Promise.all([
    ctx.header(tag(block)), ctx.proof(target, keys.map(slot), tag(block))
  ]);
  check(number(header.number) === block && proof.address.toLowerCase() === target.toLowerCase());
  const nodes = list => {
    check(Array.isArray(list) && list.length && list.every(n => /^0x([a-f0-9]{2})+$/i.test(n)));
    return list;
  };
  const paths = keys.map(key => nodes(proof.storageProof.find(p => BigInt(p.key) === BigInt(key))?.proof));
  return [rawHeader(header), nodes(proof.accountProof), ...paths];
}

// EIP-2935 stores 8,191 parent hashes. Older ballots need intermediate
// historical links. The Governor validates every supplied proof in eth_call.
export async function snapshot(ctx, block) {
  check(block > 0 && block < ctx.block);
  const [original, account] = await evidence(ctx, dcult, [], block);
  let recent = original;
  const links = [];
  while (ctx.block - block > 8191) {
    const newer = Math.min(ctx.block - 1, block + 8191);
    const [header, ring, path] = await evidence(ctx, history, [block % 8191], newer);
    links.unshift([recent, ring, path]);
    recent = header;
    block = newer;
  }
  return [recent, links, account];
}

// _cumulativeAtStart also accepts a header after the cutoff if the reserves
// were already in effect then. Allow about five minutes for wallet review,
// stopping immediately before the first later pair update. The time of the
// last update is monotonic here, so at most six historical reads are needed.
async function priceBlock(ctx, boundary, start) {
  const limit = Math.min(ctx.block - 1, boundary + 25);
  if (limit <= boundary || !ctx.callAt) return boundary;
  const unchanged = async block => {
    const raw = await ctx.callAt(pair, encode('getReserves()'), block);
    return decode(['uint112', 'uint112', 'uint32'], raw)[2] <= start;
  };
  let lo = boundary, hi = limit;
  try {
    if (await unchanged(hi)) return hi;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (await unchanged(mid)) lo = mid;
      else hi = mid;
    }
    return lo;
  } catch {
    // Historical eth_call is optional. The adjacent boundary headers and
    // the Treasury's on-chain verification are still mandatory.
    return boundary;
  }
}

async function price(ctx, seconds) {
  const reserves = await ctx.call(pair, encode('getReserves()'));
  const [, , updated] = decode(['uint112', 'uint112', 'uint32'], reserves);
  const start = ctx.timestamp - seconds;
  // This is the Treasury's own shortcut when the pair did not change.
  if (updated <= start) return ['0x', '0x', [], [], []];

  // Twelve-second slots bound the search even if some blocks were missed.
  let lo = ctx.block - seconds / 12;
  // Start with the no-missed-slots estimate and correct it using timestamps.
  // Usually two reads bracket the cutoff. Retain binary search for long gaps.
  const estimate = await ctx.header(tag(lo));
  check(number(estimate.number) === lo && number(estimate.timestamp) <= start);
  const drift = start - number(estimate.timestamp);
  let hi = Math.min(ctx.block, lo + Math.floor(drift / 12) + 1);
  if (hi - lo > 1) {
    const candidate = await ctx.header(tag(hi - 1));
    check(number(candidate.number) === hi - 1);
    if (number(candidate.timestamp) <= start) lo = hi - 1;
    else --hi;
  }
  while (hi - lo > 1) {
    const mid = Math.floor((hi + lo) / 2);
    const h = await ctx.header(tag(mid));
    check(number(h.number) === mid);
    if (number(h.timestamp) <= start) lo = mid;
    else hi = mid;
  }
  const block = await priceBlock(ctx, lo, start);
  const [[header, account, reservesPath, cumulative], next] = await Promise.all([
    evidence(ctx, pair, [8, 9], block), ctx.header(tag(block + 1))
  ]);
  check(number(next.number) === block + 1 && next.parentHash.toLowerCase() === keccak256(header));
  return [header, rawHeader(next), account, reservesPath, cumulative];
}

export function treasuryOperation(entry) {
  const { action, id, witness } = entry;
  check(!entry.fork);
  const operations = {
    open: () => calldata('openAutomatic', [priceType], [witness]),
    anchor: () => calldata('anchorSnapshot', ['uint256', snapshotType], [id, witness]),
    finalize: () => encode('finalize()'),
    execute: () => calldata('executeNext', [priceType], [witness])
  };
  check(Object.hasOwn(operations, action));
  return [governor, true, operations[action]()];
}

export function treasuryOutcome(entry, [ok, raw]) {
  if (!ok) return 'failed';
  if (entry.action === 'anchor') {
    check(raw === '0x');
    return 'success';
  }
  const value = uint(raw);
  if (entry.action === 'execute' && !value) return 'empty';
  const expected = { open: entry.id, execute: entry.gross, finalize: entry.queueHead }[entry.action];
  check(expected !== undefined);
  return value === BigInt(expected) ? 'success' : 'changed';
}

async function simulate(ctx, entry) {
  const [to, , data] = treasuryOperation(entry);
  return ctx.call(to, data);
}

async function opening(ctx) {
  if (!uint(await ctx.call(cult, encode('balanceOf(address)', treasury)))) return [];
  const witness = await price(ctx, 86400);
  const quote = calldata('fundingAmount', [priceType], [witness]);
  const amount = uint(await ctx.call(treasury, quote));
  if (!amount) return [];
  const count = uint(await ctx.call(governor, encode('proposalCount()')));
  const entry = { kind: 'treasury', action: 'open', amount, id: number(count + 1n), witness };
  check(treasuryOutcome(entry, [true, await simulate(ctx, entry)]) === 'success');
  return [entry];
}

// The Stable group's equal-weight share is capped at 20% in a mixed
// allocation. The first addresses in each group get the residual wei.
export function fundingShares(received, stable) {
  check(received > 0n && stable.length > 0 && stable.length <= 10);
  const total = BigInt(stable.length);
  const count = BigInt(stable.filter(Boolean).length);
  let stableAmount = received * count / total;
  if (count < total && stableAmount > received / 5n) stableAmount = received / 5n;
  const left = [received - stableAmount, stableAmount], groups = [total - count, count];
  check(left.every((amount, index) => amount >= groups[index]));
  return stable.map(flag => {
    const i = Number(flag);
    const share = (left[i] - 1n) / groups[i] + 1n;
    left[i] -= share;
    groups[i]--;
    return share;
  });
}

async function settlement(ctx, id, amount) {
  const [gross, required] = decode(['uint256', 'uint256'],
    await ctx.call(treasury, encode('investmentQuote(uint256)', amount)));
  if (!gross || uint(await ctx.call(cult, encode('balanceOf(address)', treasury))) < required) return [];
  const [modules] = decode(['address[]'], await ctx.call(governor, encode('ballotModules(uint256)', id)));
  check(modules.length > 0 && modules.length <= 10);
  const witness = await price(ctx, 420);
  const entry = { kind: 'treasury', action: 'execute', id, amount, gross, witness };
  const balances = modules.map(m => [weth, true, encode('balanceOf(address)', m)]);
  const categories = modules.map(m => [registry, false, encode('isStable(address)', m)]);
  const rows = await aggregate(ctx.call, [...balances, treasuryOperation(entry), ...balances, ...categories]);
  check(rows.every(([ok]) => ok));
  const status = treasuryOutcome(entry, rows[modules.length]);
  if (status === 'empty') return [];
  check(status === 'success');
  const shares = modules.map((_, i) => uint(rows[modules.length + i + 1][1]) - uint(rows[i][1]));
  const stable = rows.slice(-modules.length).map(([, raw]) => bool(raw));
  const received = shares.reduce((a, b) => a + b);
  check(fundingShares(received, stable).every((share, i) => share === shares[i]));
  return [{ ...entry, modules, shares, stable, received }];
}

export async function readTreasury(ctx) {
  const inputs = ['treasury()', 'needsFinalization()', 'activeAllocation()', 'canOpenAutomatic()', 'queueHead()']
    .map(method => [governor, true, encode(method)]);
  const rows = await aggregate(ctx.call, inputs);
  check(rows.every(([ok]) => ok));
  const [destination, due, allocation, available, head] = rows.map(([, raw]) => raw);
  check(decode(['address'], destination)[0] === treasury);
  const id = number(uint(allocation)), queue = number(uint(head));
  const ready = bool(available), finalize = bool(due);
  check((!queue || queue === id) && (!ready || !id));
  // Finalizing can revoke a prior allocation. Re-read before proposing a sale.
  if (finalize) return [await finalization(ctx, id, queue)];

  let amount, snapshotBlock, closes, root, recorded;
  if (id) {
    const raw = await ctx.call(governor, encode('proposals(uint256)', id));
    [, snapshotBlock, closes, , amount, , root, , , , recorded] = decode(
      ['address', 'uint64', 'uint64', 'address', 'uint96', 'bytes32', 'bytes32',
        'uint256', 'uint256', 'uint256', 'uint8'], raw);
    check(amount > 0n && snapshotBlock <= ctx.block && recorded === (queue ? 3n : 0n));
  }
  if (queue) return settlement(ctx, id, amount);
  if (ready) return opening(ctx);
  if (!id || snapshotBlock >= ctx.block || BigInt(root) !== 0n) return [];
  check(closes > ctx.timestamp);
  const witness = await snapshot(ctx, number(snapshotBlock));
  const entry = { kind: 'treasury', action: 'anchor', id, amount, witness };
  check(await simulate(ctx, entry) === '0x');
  return [entry];
}
