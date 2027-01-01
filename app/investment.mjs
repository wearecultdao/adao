import { formatCult } from '../lib/vault.mjs';
import { governor } from '../lib/treasury.mjs';
import { launch } from '../lib/deployment.mjs';
import { poolName, short } from '../lib/ballots.mjs';
const units = (raw, token) => formatCult(raw) + '\u00a0' + token;
const cult = raw => units(raw, 'CULT');
const weth = raw => units(raw, 'WETH');

export function waitTime(seconds) {
  for (const [unit, divisor] of [['day',86400],['hour',3600],['minute',60],['second',1]]) {
    if (seconds % divisor === 0) {
      const count = seconds / divisor;
      return count + ' ' + unit + (count === 1 ? '' : 's');
    }
  }
}

function moduleLabel(address, details) {
  if (!launch.includes(address)) return address;
  const label = poolName(address);
  details.push(label + ' · ' + address);
  return label + ' · ' + short(address);
}

export function describeInvestment(entry) {
  const { action, amount, id, decision, details } = entry;
  if (entry.kind === 'round') {
    const common = { name: 'This DAO’s governor', to: governor, extra: [] };
    return action === 'notice' ? { ...common,
      title: 'Announce a proposal round',
      copy: 'Open submissions in seven days. No vote starts now.',
      effect: 'The notice period would start', method: 'announceModuleRound()'
    } : { ...common, title: 'Verify the snapshot for proposal #' + id,
      copy: 'Confirm voting power for this proposal. The voting deadline stays the same.',
      effect: 'The snapshot would be recorded', method: 'anchorSnapshot(' + id + ', snapshot proof)' };
  }
  if (entry.kind === 'pool') {
    const texts = {
      fees: ['Collect fees', 'Use fees to buy CULT for the community vault and dCULT stakers.', 'Fees would be distributed'],
      observe: ['Start a range check', 'Start the waiting period while the position stays outside its range.', 'The waiting period would start'],
      add: ['Add idle capital', 'Add the pool’s unused funds to its current position.', 'Capital would be added'],
      rebalance: ['Rebalance', 'Move the position into the range set by the pool’s rules.', 'The position would move']
    };
    const technical = details.position ? ['Position #' + details.position,
      'Current range · ' + details.lower + ' to ' + details.upper] : [];
    const extra = [];
    if (details.wait) extra.push('Waiting period · ' + waitTime(details.wait));
    if (details.nextLower != null) extra.push('New range · ' + details.nextLower + ' to ' + details.nextUpper);
    if (details.vaultReceived) extra.push('Vault · ' + cult(details.vaultReceived),
      'dCULT distributor · ' + cult(details.distributorReceived));
    const name = 'Pool ' + entry.label + ' · ' + entry.pair;
    if (action === 'exit') {
      const full = details.bps === 10000;
      if (details.external) {
        const instruction = full ? 'Request a full withdrawal and retire this module.'
          : 'Request a withdrawal of ' + details.bps / 100 + '% of the module’s active units.';
        return { title: 'Execute withdrawal · Module ' + entry.label,
          copy: 'Proposal #' + id + ' · ' + instruction + ' The external strategy controls the movement of funds.',
          effect: 'The module would accept the withdrawal call',
          name: 'This DAO’s governor', to: governor, method: 'executeExit(' + id + ')',
          extra: ['External module\n' + entry.pool] };
      }
      const withdrawal = full ? 'Withdraw all funds and close the pool permanently.' : 'Withdraw ' + details.bps / 100 + '% of the position.';
      return { title: 'Execute withdrawal · Pool ' + entry.label, copy: 'Proposal #' + id + ' · ' + withdrawal,
        effect: full ? 'The pool would close' : 'The withdrawal would go through',
        name: 'This DAO’s governor', to: governor, method: 'executeExit(' + id + ')',
        extra: [moduleLabel(entry.pool, technical) + ' · ' + entry.pair, ...extra], technical };
    }
    const [title, copy, effect] = texts[action];
    return { title: title + ' · Pool ' + entry.label, copy, effect, extra, technical,
      name, to: entry.pool, method: action === 'rebalance' ? 'performUpkeep(abi.encode(uint8(1)))' : entry.method };
  }

  const open = amount && units(amount, 'ETH');
  const decisions = {
    approved: 'Record the decision so the treasury can settle this reinvestment separately.',
    paused: 'Record the community’s decision to pause this reinvestment.',
    expired: 'Close the ballot because its snapshot was never verified.',
    revoked: 'Record the cancellation of this reinvestment.',
    administrative: entry.decisions || 'Record the decisions on ballots that have closed.'
  };
  const actions = {
    open: ['Propose reinvestment', 'Open a vote on up to ' + open + ' from the treasury. No CULT is sold yet.', 'The ballot would open', 'openAutomatic(price proof)'],
    anchor: ['Verify the voting snapshot', 'Confirm the voting power for this DAO’s reinvestment ballot. The community would have seven days to pause it.', 'The snapshot would be recorded', 'anchorSnapshot(' + id + ', snapshot proof)'],
    finalize: ['Finalize decisions', entry.decisions || decisions[decision], 'The decision would be recorded', 'finalize()'],
    execute: ['Settle reinvestment', '', 'The treasury would distribute WETH', 'executeNext(price proof)']
  };
  let [title, copy, effect, method] = actions[action];
  const extra = [], technical = [];
  if (id) title += ' #' + id;
  if (action === 'execute') {
    copy = 'Sell ' + cult(entry.gross) + ' from the treasury and distribute an estimated ' + weth(entry.received) + ' to the approved modules.';
    entry.shares.forEach((value, i) => extra.push((moduleLabel(entry.modules?.[i], technical) ?? 'Module ' + (i + 1)) +
      '\n' + weth(value) + (entry.stable ? ' · ' + (entry.stable[i] ? 'Stable' : 'Standard') : '')));
  }
  return { title, copy, effect, method, extra, technical, name: 'This DAO’s governor', to: governor };
}
