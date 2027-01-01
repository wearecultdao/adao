import { getAddress, id as hash, keccak256 } from '../vendor/abi.mjs';
import { aggregate, decode, encode } from './multicall.mjs';
import { governor, registry } from './deployment.mjs';
import { moduleDeclarations } from './proposer.mjs';

const proposed = hash('Proposed(uint256,uint256,address,address,uint256,uint256,uint256,string)');
const word = value => '0x' + BigInt(value).toString(16).padStart(64, '0');
const unit = 10n ** 18n;

function check(valid) {
  if (!valid) throw new Error('Invalid proposal details');
}

// Description text is supplementary. Only accept the original Governor event
// for this ballot, in the recorded block, matching the stored commitment.
async function description(ctx, proposal) {
  if (!ctx.logs || proposal.action === 2) return;
  const { id, proposer, snapshotBlock, descriptionHash } = proposal;
  const topics = [proposed, word(id), null, word(getAddress(proposer))];
  const logs = await ctx.logs(governor, topics, snapshotBlock);
  check(Array.isArray(logs) && logs.length === 1);
  const [log] = logs;
  check(!log.removed && getAddress(log.address) === governor && Number(log.blockNumber) === snapshotBlock);
  check(log.topics.length === 4 && topics.every((t, i) => !t || log.topics[i].toLowerCase() === t));
  const [first] = decode(['uint256'], log.topics[2]);
  check(first > 0n && first <= id);
  const [recipient, amount, block, closes, text] = decode(
    ['address', 'uint256', 'uint256', 'uint256', 'string'], log.data
  );
  check(recipient === getAddress(proposal.recipient) && amount === proposal.amount && block === BigInt(snapshotBlock));
  check(closes > 0n && (proposal.closesAt === undefined || closes === BigInt(proposal.closesAt)));
  check(hash(text) === descriptionHash.toLowerCase());
  return text;
}

async function fields(ctx, { id, action, recipient, amount }) {
  check(Number.isSafeInteger(id) && id > 0 && Number.isInteger(action) && action >= 0 && action <= 6);
  const module = getAddress(recipient);
  check(Boolean(BigInt(module)) === [0, 1, 3, 4].includes(action));
  if (action === 2) {
    // Treasury.validGrant accepts fixed tiers, then a continuous range.
    check(typeof amount === 'bigint' && ([unit / 4n, unit / 2n, unit, 5n * unit].includes(amount) ||
      (amount >= 9n * unit && amount <= 20n * unit)));
  } else check(amount === 0n);

  const read = async (name, types) => decode(types, await ctx.call(governor, encode(name + '(uint256)', id)));
  switch (action) {
    case 0: {
      // The vote is bound to the original category and code. A module may
      // change its declarations while voting is still open.
      const [[category], current] = await Promise.all([
        read('moduleCategory', ['uint8']), moduleDeclarations(ctx, module)
      ]);
      check(category === 1n || category === 2n);
      return { category: Number(category), currentCategory: current.category, managed: current.managed,
        compatible: current.compatible, currentCode: current.moduleCode };
    }
    case 1: {
      // Removal must still be possible when the module stops responding.
      const [value] = decode(['uint8'], await ctx.call(registry, encode('pinnedCategory(address)', module)));
      check(value === 1n || value === 2n);
      return { category: Number(value) };
    }
    case 2:
    case 6: {
      const [seconds] = await read('intervalOf', ['uint256']);
      check([1296000n, 2592000n, 5184000n].includes(seconds));
      const interval = Number(seconds);
      if (action === 6) return { interval };
      // The opening ballot freezes its own list, in ascending address order.
      const [list] = await read('ballotModules', ['address[]']);
      check(list.length > 0 && list.length <= 10);
      const modules = Array.from(list);
      check(modules.every((item, i) => BigInt(item) > (i ? BigInt(modules[i - 1]) : 0n)));
      const rows = await aggregate(ctx.call, modules.map(address => [registry, false, encode('pinnedCategory(address)', address)]));
      const moduleCategories = rows.map(([ok, data]) => {
        check(ok);
        const [category] = decode(['uint8'], data);
        check(category === 1n || category === 2n);
        return Number(category);
      });
      return { modules, moduleCategories, interval };
    }
    case 3: {
      const [share] = await read('exitBps', ['uint256']);
      check((share > 0n && share <= 1000n) || share === 10000n);
      if (share === 10000n) return { exitBps: Number(share) };
      // The delay applies to execution only. Holders may vote before then.
      const [next] = decode(['uint256'], await ctx.call(governor, encode('nextPartialExitAt(address)', module)));
      check(next <= 8640000000000n); // Maximum valid JavaScript Date, expressed in seconds.
      return { exitBps: Number(share), nextPartialExitAt: Number(next) };
    }
    case 4:
    case 5: {
      const [previous, next, slot] = await read('trusteeChanges', ['address', 'address', 'uint8']);
      // A vacant slot can be filled, or just this slot can be cleared.
      check(slot <= 1n && previous !== next && (!BigInt(next) || next !== module));
      return { trustee: { slot: Number(slot), previous, next } };
    }
  }
}

export async function readDetails(ctx, proposal) {
  const bindsCode = [0, 3, 4].includes(proposal.action);
  const [details, text, pinned, current] = await Promise.all([
    fields(ctx, proposal),
    description(ctx, proposal).catch(() => undefined),
    bindsCode ? ctx.call(governor, encode('moduleCode(uint256)', proposal.id)) : undefined,
    bindsCode && proposal.action !== 0 ? ctx.code(proposal.recipient) : undefined
  ]);
  if (bindsCode) {
    const [code] = decode(['bytes32'], pinned);
    check(BigInt(code));
    details.moduleCode = code;
    if (proposal.action !== 0) details.currentCode = keccak256(current);
  }
  return text === undefined ? details : { ...details, description: text };
}
