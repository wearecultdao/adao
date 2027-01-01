// Local read-only interface for scripts. Supply an address, never a signer.
// Base-unit fields are decimal strings in all returned JSON objects.
import { readMaintenance, maintenanceEntries } from './lib/maintenance.mjs';
import { simulateBatch, simulateDelay, simulateVote as simulateDelegatee } from './lib/batch.mjs';
import { readMainnet } from './lib/rpc.mjs';
import { communityBallots, simulateCommunityVote } from './lib/community.mjs';
import { wording, ruleCopy, moduleWarning } from './lib/ballots.mjs';
import { proposalOptions, checkModule as checkListing, simulateProposal as previewProposal } from './lib/proposer.mjs';
import { holderChoices, walletState, walletSimulation, parseAmount } from './lib/personal.mjs';
import { chosen, defaults } from './lib/selection.mjs';
import { trusteeAccess } from './lib/trustee-access.mjs';
import { poolSettings as readPool, simulatePool as checkPool } from './lib/trustee.mjs';
import { trusteeMethods } from './lib/trustee-rules.mjs';
import { nominationRights } from './lib/nominations.mjs';
import { simulateCancellation } from './lib/nomination-cancel.mjs';

function json(value) {
  return JSON.parse(JSON.stringify(value, (key, v) =>
    key === 'witness' ? undefined : typeof v === 'bigint' ? v.toString() : v));
}

function key(entry) {
  const label = entry.label?.includes('…') ? entry.pool : entry.label;
  return [entry.kind, label, entry.action, entry.id].filter(v => v != null).join('/');
}

export async function maintenance(include, fetchImpl) {
  const snapshot = await readMaintenance(fetchImpl);
  const entries = maintenanceEntries(snapshot).filter(entry => !entry.afterStake && !entry.afterFinalize);
  const selection = defaults(entries);
  const actions = entries.map((entry, i) => ({ ...entry, key: key(entry), selectedByDefault: selection[i] }));
  const report = { chainId: 1, block: snapshot.block, missing: snapshot.missing, actions };
  if (snapshot.missingProofs) report.missingProofs = snapshot.missingProofs;
  if (include === undefined) return json(report);
  if (!Array.isArray(include) || new Set(include).size !== include.length) throw new Error('Choose distinct maintenance keys');
  const subset = chosen(entries, entries.map(entry => include.includes(key(entry))));
  if (subset.length !== include.length) throw new Error('Unavailable call, conflicting pool actions or unmet staking prerequisite');
  if (!subset.length) return json({ ...report, calls: [] });
  const { outcomes, block } = await readMainnet({ outcomes: ctx => simulateBatch(ctx, subset) }, fetchImpl);
  const calls = subset.map((entry, i) => ({ key: key(entry), callStatus: outcomes[i] }));
  return json({ ...report, simulatedAt: block, calls });
}

export async function followUp(include, target, fetchImpl) {
  const entries = maintenanceEntries(await readMaintenance(fetchImpl)).filter(entry => !entry.afterStake && !entry.afterFinalize);
  if (!Array.isArray(include)) throw new Error('Supply selected keys');
  const subset = chosen(entries, entries.map(entry => include.includes(key(entry))));
  const index = subset.findIndex(entry => key(entry) === target);
  if (index < 0 || subset.length !== include.length) throw new Error('Refresh the maintenance list');
  const { kind } = subset[index];
  if (!['request', 'queue'].includes(kind)) throw new Error('No follow-up for this call');
  const simulate = kind === 'request' ? simulateDelegatee : simulateDelay;
  const { block, result } = await readMainnet({ result: ctx => simulate(ctx, subset, index) }, fetchImpl);
  return json({ block, target, step: kind === 'request' ? 'delegateeVote' : 'execution', result });
}

export async function holder(address, fetchImpl) {
  const state = await walletState(address, fetchImpl);
  const actions = holderChoices(state);
  return json({ chainId: 1, address, ...state, tabs: actions, actions });
}

export async function simulate(address, action, cultAmount, fetchImpl) {
  if (action === 'claim' && cultAmount != null) throw new Error('Claim takes no amount');
  const amount = action === 'claim' ? 0n : parseAmount(cultAmount);
  return json({ chainId: 1, address, ...await walletSimulation(address, action, amount, fetchImpl) });
}

export async function ballots(address, fetchImpl) {
  const { block, missing, missingProofs, ballots } = await communityBallots(address, fetchImpl);
  return json({ chainId: 1, address, block, missing, missingProofs, ballots: ballots.map(b => ({
    ...b, ...wording(b), rule: ruleCopy(b), warning: moduleWarning(b) || undefined,
    deadline: b.action === 2 && !b.anchored ? 'verifySnapshot' : 'closeVoting'
  })) });
}

export async function simulateVote(address, id, choice, fetchImpl) {
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('Supply a proposal ID');
  if (choice === 'skip') return { chainId: 1, address, id, state: 'skipped' };
  if (!['yes', 'no'].includes(choice)) throw new Error('Choose yes, no or skip');
  return json({ chainId: 1, address, id,
    ...await simulateCommunityVote(address, id, choice === 'yes', undefined, fetchImpl) });
}

export async function proposals(address, fetchImpl) {
  return json({ chainId: 1, address, ...await proposalOptions(address, fetchImpl) });
}

export async function nominations(address, fetchImpl) {
  return json({ chainId: 1, address, ...await nominationRights(address, fetchImpl) });
}

export async function simulateCancelNomination(address, id, fetchImpl) {
  const result = await simulateCancellation(address, id, fetchImpl);
  return json({ chainId: 1, address, id, state: result ? 'simulated' : 'unavailable',
    recipient: result?.recipient, closesAt: result?.closesAt });
}

export async function checkModule(address, recipient, fetchImpl) {
  return json({ chainId: 1, address, recipient, ...await checkListing(address, recipient, fetchImpl) });
}

export async function simulateProposal(address, draft, fetchImpl) {
  return json({ chainId: 1, address, ...await previewProposal(address, draft, fetchImpl) });
}

export async function trusteePools(address, fetchImpl) {
  return json({ chainId: 1, address, ...await trusteeAccess(address, fetchImpl) });
}

export async function poolSettings(address, pool, fetchImpl) {
  const info = await readPool(address, pool, fetchImpl);
  return json({ chainId: 1, address, ...info, methods: info.methods?.map(method => ({
    method, ...trusteeMethods[method]
  })) });
}

export async function simulatePool(address, pool, method, args = [], fetchImpl) {
  return json({ chainId: 1, address, ...await checkPool(address, pool, method, args, undefined, fetchImpl) });
}
