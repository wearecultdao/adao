import { AbiCoder, getAddress, keccak256 } from '../vendor/abi.mjs';
import { aggregate, decode, encode } from './multicall.mjs';
import { governor, snapshot, snapshotType, calldata } from './treasury.mjs';
import { treasury, vault } from './vault.mjs';
import { activationBlock } from './deployment.mjs';
import { readMainnet } from './rpc.mjs';
import { readDetails } from './ballot-details.mjs';

const dcult = '0x2d77B594B9BBaED03221F7c63Af8C4307432daF1';
const abi = AbiCoder.defaultAbiCoder();
const uint = raw => decode(['uint256'], raw)[0];
const addr = raw => decode(['address'], raw)[0];
const slots = ['first', 'last', 'allocation'];
const recordTypes = ['address','uint64','uint64','address','uint96','bytes32','bytes32','uint256','uint256','uint256','uint8'];
export const period = 7 * 86400;

function check(valid) {
  if (!valid) throw new Error('Community ballot data could not be verified');
}
function number(raw) {
  check(Number.isSafeInteger(Number(raw)) && raw >= 0);
  return Number(raw);
}

export function rule({ action, exitBps }) {
  if (action === 2) return { denominator: 20n, affirmative: false, pause: true };
  if (action >= 4 || (action === 3 && exitBps === 10000)) {
    return { denominator: 4n, affirmative: true, pause: false };
  }
  return { denominator: action === 3 ? 10n : 20n, affirmative: false, pause: false };
}

export function threshold(proposal, supply, vaultBalance) {
  check(supply > vaultBalance && vaultBalance >= 0n);
  const outside = supply - vaultBalance;
  const cap = outside / 4n;
  const basis = outside + (vaultBalance < cap ? vaultBalance : cap);
  return (basis - 1n) / rule(proposal).denominator + 1n;
}

// This is the decision with a hypothetical final tally. Nothing is finalized.
export function voteEffect(ballot, choice) {
  check(typeof choice === 'boolean' && ballot.weight > 0n && ballot.quorum > 0n);
  const yes = ballot.yes + (choice ? ballot.weight : 0n);
  const no = ballot.no + (choice ? 0n : ballot.weight);
  return tallyEffect({ ...ballot, yes, no });
}

export function tallyEffect(ballot) {
  const { yes, no } = ballot;
  const { pause, affirmative } = rule(ballot);
  const met = ballot.quorum > 0n && (affirmative ? yes : yes + no) >= ballot.quorum;
  const passes = met && (pause ? yes > no : yes >= 2n * no);
  return { yes, no, met, decision: pause ? (passes ? 'paused' : 'proceed') : (passes ? 'approved' : 'rejected') };
}

async function views(ctx, inputs) {
  const rows = await aggregate(ctx.call, inputs.map(([to, name, ...args]) => [to, true, encode(name, ...args)]));
  check(rows.every(([ok]) => ok));
  return rows.map(([, raw]) => raw);
}

async function discover(ctx, voter) {
  check(BigInt(voter) !== 0n && voter !== vault);
  const [token, destination, communityVault, count, first, last, allocation, balance, duration] = await views(ctx, [
    [governor, 'DCULT()'], [governor, 'treasury()'], [governor, 'vault()'], [governor, 'proposalCount()'],
    [governor, 'firstInRound()'], [governor, 'lastInRound()'], [governor, 'activeAllocation()'],
    [dcult, 'balanceOf(address)', voter], [governor, 'VOTING_PERIOD()']
  ]);
  check(addr(token) === dcult && addr(destination) === treasury && addr(communityVault) === vault && uint(duration) === BigInt(period));
  const ids = [first, last, allocation].map(raw => number(uint(raw)));
  check(ids.every(id => id <= uint(count)) && ids[1] >= ids[0] && !!ids[0] === !!ids[1]);
  if (ids[1] === ids[0]) ids[1] = 0;
  check(!ids[2] || (ids[2] !== ids[0] && ids[2] !== ids[1]));
  return { voter, current: uint(balance), ids };
}

// Verify the dCULT balance through the same storage proof reader the Governor
// uses. A vote can supply the first snapshot itself. Legacy votes never enter.
export async function votingProof(ctx, voter, proposal) {
  const { snapshotBlock: height, root } = proposal;
  const key = keccak256(abi.encode(['address', 'uint256'], [voter, 151]));
  const tag = '0x' + height.toString(16);
  const proof = await ctx.proof(dcult, [key], tag);
  check(getAddress(proof.address) === dcult && proof.storageProof.length === 1);
  const [{ key: path, value, proof: nodes }] = proof.storageProof;
  check(BigInt(path) === BigInt(key) && /^0x[0-9a-f]+$/i.test(value) && Array.isArray(nodes) && nodes.length);
  // An absent storage slot cannot be decoded as a membership proof. Confirm
  // zero independently with a historical contract read before hiding a ballot.
  if (BigInt(value) === 0n) {
    check(uint(await ctx.callAt(dcult, encode('balanceOf(address)', voter), height)) === 0n);
    return { historical: 0n };
  }
  let evidence = ['0x', [], []], storageRoot = root;
  if (!BigInt(root)) {
    const reuse = (target, keys, block) => target === dcult && !keys.length && block === tag
      ? Promise.resolve(proof) : ctx.proof(target, keys, block);
    evidence = await snapshot({ ...ctx, proof: reuse }, height);
    const rootData = calldata('snapshotRoot', ['uint256','address',snapshotType], [height, dcult, evidence]);
    [storageRoot] = decode(['bytes32'], await ctx.call(treasury, rootData));
  }
  check(storageRoot.toLowerCase() === proof.storageHash.toLowerCase());
  const data = calldata('storageValue', ['bytes32','bytes32','bytes[]'], [storageRoot, key, nodes]);
  const historical = uint(await ctx.call(treasury, data));
  check(historical === BigInt(value));
  return { historical, evidence, nodes };
}

async function prepare(ctx, config, id) {
  const { voter, current } = config;
  if (!id || !current) return;
  const [state, used, raw, type] = await views(ctx, [
    [governor, 'state(uint256)', id], [governor, 'hasVoted(uint256,address)', id, voter],
    [governor, 'proposals(uint256)', id], [governor, 'actionOf(uint256)', id]
  ]);
  const [status] = decode(['uint8'], state);
  check(status <= 8n);
  if (status !== 0n || decode(['bool'], used)[0]) return;
  const [proposer, height, deadline, recipient, amount, descriptionHash, root, quorum, yes, no, recorded] = decode(recordTypes, raw);
  const action = number(decode(['uint8'], type)[0]);
  check(action <= 6 && (action === 2) === (config.ids[2] === id));
  check(height >= activationBlock && height <= ctx.block && recorded === 0n && Boolean(BigInt(root)) === Boolean(quorum));
  check(BigInt(proposer) && (action !== 2 || proposer === governor));
  if (height === BigInt(ctx.block) || deadline <= ctx.timestamp) return;
  const proposal = { id, action, proposer, recipient, amount, descriptionHash, root,
    snapshotBlock: number(height), closesAt: number(deadline), yes, no, quorum, anchored: !!BigInt(root) };
  const proof = await votingProof(ctx, voter, proposal);
  if (proof.historical === 0n) return;
  const details = await readDetails(ctx, proposal);
  if (details.trustee) {
    const target = action === 5 ? governor : recipient;
    const seats = action === 5 ? ['nominationTrustee()', 'secondNominationTrustee()'] : ['trustee()', 'secondTrustee()'];
    // External modules may return caller-dependent results. Match the
    // Governor's view of both seats rather than querying as Multicall.
    const occupants = action === 5 ? (await views(ctx, seats.map(method => [target, method]))).map(addr) :
      await Promise.all(seats.map(async method => addr(await ctx.call(target, encode(method), governor))));
    const { slot, previous, next } = details.trustee;
    const other = occupants[1 - slot];
    check(occupants[slot] === previous && (!BigInt(next) || next !== other));
    details.trustee.other = other;
  }
  const ballot = { ...proposal, ...details, current, historical: proof.historical,
    weight: current < proof.historical ? current : proof.historical,
    method: action === 2 ? 'castPauseVote' : 'castVote' };
  if (!ballot.anchored) {
    const [supply, held] = await views(ctx, [
      [dcult, 'getPastTotalSupply(uint256)', height], [vault, 'pastDcultBalance(uint256)', height]
    ]);
    ballot.quorum = threshold(ballot, uint(supply), uint(held));
  }
  return { ballot, proof };
}

export async function communityBallots(address, fetchImpl) {
  const voter = getAddress(address);
  if (voter === vault || !BigInt(voter)) return { ballots: [], missing: [] };
  // Each active slot can fail over independently. Round IDs need not be adjacent.
  const scans = new WeakMap();
  const checks = Object.fromEntries(slots.map((name, index) => [name, async ctx => {
    if (!scans.has(ctx)) scans.set(ctx, discover(ctx, voter));
    const config = await scans.get(ctx);
    return (await prepare(ctx, config, config.ids[index]))?.ballot;
  }]));
  const result = await readMainnet(checks, fetchImpl);
  return { block: result.block, missing: result.missing,
    ...(result.missingProofs && { missingProofs: result.missingProofs }),
    ballots: slots.map(name => result[name]).filter(Boolean).sort((a,b) => a.id - b.id) };
}

export async function checkVote(ctx, voter, id, choice, expected) {
  check(typeof choice === 'boolean' && Number.isSafeInteger(id) && id > 0);
  const config = await discover(ctx, voter);
  const prepared = config.ids.includes(id) && await prepare(ctx, config, id);
  if (!prepared) return { state: 'unavailable' };
  const { ballot, proof } = prepared;
  // The description hash covers only the text. Compare the actual decision
  // and the balances the holder reviewed, including any changed tally.
  if (expected && (['id', 'action', 'proposer', 'recipient', 'amount', 'descriptionHash', 'root',
    'snapshotBlock', 'weight', 'current', 'historical', 'quorum', 'closesAt', 'anchored', 'yes', 'no',
    'category', 'moduleCode', 'currentCode', 'managed', 'currentCategory', 'compatible',
    'exitBps', 'nextPartialExitAt', 'interval'].some(key => expected[key] !== ballot[key]) ||
    JSON.stringify(expected.trustee) !== JSON.stringify(ballot.trustee) ||
    JSON.stringify(expected.moduleCategories) !== JSON.stringify(ballot.moduleCategories) ||
    JSON.stringify(expected.modules) !== JSON.stringify(ballot.modules))) return { state: 'changed', ballot };
  const data = calldata(ballot.method, ['uint256','bool',snapshotType,'bytes[]'], [id, choice, proof.evidence, proof.nodes]);
  // The voter must be msg.sender, including when the connected wallet is a Safe.
  const weight = uint(await ctx.call(governor, data, voter));
  check(weight === ballot.weight);
  return { state: 'simulated', ballot, choice, weight, data, ...voteEffect(ballot, choice) };
}

export async function simulateCommunityVote(address, id, choice, expected, fetchImpl) {
  const voter = getAddress(address);
  const { block, result } = await readMainnet({ result: ctx => checkVote(ctx, voter, id, choice, expected) }, fetchImpl);
  return { block, ...result };
}
