import { formatCult } from './vault.mjs';
import { rule, tallyEffect } from './community.mjs';
import { launch } from './deployment.mjs';

const [A, B] = launch;
const zero = '0x' + '0'.repeat(40);
export const short = address => address.slice(0, 6) + '…' + address.slice(-4);
export const poolName = address => address === A ? 'Pool A' : address === B ? 'Pool B' : 'module ' + short(address);
export const votingPower = raw => formatCult(raw) + '\u00a0dCULT';
export const categoryName = category => category === 1 ? 'Standard' : category === 2 ? 'Stable' : 'Unavailable';
export const time = seconds => new Date(seconds * 1000).toLocaleString('en-GB', {
  day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC'
}) + ' UTC';

export function fundingSplit(categories) {
  if (!categories || categories.length <= 1) return '';
  const stable = categories.filter(category => category === 2).length;
  if (!stable || stable === categories.length) return 'Each module receives an equal share, subject to rounding.';
  const share = stable * 5 >= categories.length ? '20%' : stable + '/' + categories.length;
  return 'Stable modules share ' + share + ' of the WETH. Standard modules share the rest. Shares within each group are equal, subject to rounding.';
}

export function moduleWarning(b) {
  if (b.moduleCode && b.currentCode && b.moduleCode !== b.currentCode) {
    return 'The current code differs from the code in the proposal. Approval may have no effect.';
  }
  if (b.action === 0 && (b.managed === false || b.compatible === false ||
      b.currentCategory !== undefined && b.category !== b.currentCategory)) {
    return 'The module no longer meets the listing requirements. Registration may fail even if the vote passes.';
  }
  return '';
}

export function wording(b) {
  const { action, recipient, amount, interval, trustee, exitBps } = b;
  if (action === 2) {
    const targets = b.modules.length === 1 ? poolName(b.modules[0]) : b.modules.length +
      (b.modules.every(address => launch.includes(address)) ? ' pools' : ' modules');
    return {
      question: 'Pause this reinvestment for 30 days?',
      summary: 'Up to ' + formatCult(amount) + '\u00a0ETH worth of CULT for ' + targets + '.',
      detail: 'Sell up to ' + formatCult(amount) + '\u00a0ETH worth of treasury CULT and send the WETH to ' + targets + '.',
      yes: 'Yes, pause', no: 'No, proceed'
    };
  }
  if (action === 6) return {
    question: 'Set the reinvestment wait to ' + interval / 86400 + ' days?',
    detail: 'After future settlements, the treasury would wait ' + interval / 86400 + ' days before a new ballot could open.'
  };
  const pool = recipient === zero ? '' : poolName(recipient);
  const launchPool = launch.includes(recipient);
  const target = launchPool ? 'pool' : 'module';
  if (action === 0 || action === 1) return {
    question: (action === 0 ? 'Register ' : 'Delist ') + pool + '?',
    summary: action === 0 ? 'Allow future funding.' : 'Stop future funding without withdrawing funds.',
    detail: action === 0 ? 'Make this ' + target + ' eligible for future funding.' + (launchPool ? '' :
      ' Review its code, custody, trustee permissions, exits and 50/50 CULT split. Interface checks can’t verify how funds move.') :
      'Stop funding this ' + target + '. An unpaid allocation that includes it may be canceled.'
  };
  if (action === 3) return exitBps === 10000 ? {
    question: 'Exit ' + pool + ' completely?',
    summary: 'This would permanently retire the ' + target + '.',
    detail: 'Retire the ' + target + ' and authorize a separate full withdrawal. An unpaid allocation that includes it may be canceled.' +
      (launchPool ? '' : ' Review how this module handles withdrawals.')
  } : {
    question: 'Withdraw ' + (exitBps / 100) + '% from ' + pool + '?',
    summary: 'Withdrawal requires a separate call after approval.',
    detail: (launchPool ? 'Use this share of the position to buy and distribute CULT.' :
      'Review how this module handles partial withdrawals.') +
      ' Partial withdrawals from this ' + target + ' must be at least 30 days apart.' +
      (b.nextPartialExitAt > (b.closesAt ?? Date.now() / 1000) ? ' The wait ends on ' + time(b.nextPartialExitAt) + '.' : '')
  };
  if (action === 4 || action === 5) {
    const seat = action === 4 ? pool + ' trustee' : 'nomination trustee';
    const { previous, next, slot } = trustee;
    const verb = previous === zero ? 'Appoint' : next === zero ? 'Remove' : 'Replace';
    const which = slot === 0 ? 'first' : 'second';
    const change = previous === zero ? short(next) + ' would fill the vacant seat.' :
      next === zero ? 'The seat held by ' + short(previous) + ' would become vacant.' :
        short(next) + ' would replace ' + short(previous) + ' in one vote.';
    const detail = change + (action === 5
      ? ' Either trustee can nominate a module without holding dCULT. The other seat and module trustees stay unchanged.'
      : ' The other seat stays unchanged.');
    const summary = previous === zero ? short(next) : next === zero ? short(previous)
      : short(previous) + ' → ' + short(next);
    return { question: verb + ' the ' + which + ' ' + seat + '?', summary, detail };
  }
  throw new Error('Unknown decision');
}

export function ruleCopy(b) {
  const { denominator, affirmative, pause } = rule(b);
  const floor = (100n / denominator) + '% of the voting basis';
  if (pause) return 'A pause needs more Yes than No and turnout of at least ' + floor + '. Otherwise reinvestment can proceed once verified.';
  return (affirmative ? 'Yes votes must reach ' : 'Total turnout must reach ') + floor +
    '. Yes must carry at least twice the weight of No.';
}

// Always identify recipients and trustees by their entire address at review.
// The proposer's free text is separate from the Governor's binding fields.
export function reviewText(b) {
  const { question, detail, summary } = wording(b);
  const lines = [question];
  if (b.trustee) {
    const { previous, next } = b.trustee;
    if (previous !== zero) lines.push('Outgoing trustee · ' + previous);
    if (next !== zero) lines.push('Incoming trustee · ' + next);
  } else if (b.action === 2) lines.push('Planned reinvestment · ' + summary);
  else if (b.action !== 6) lines.push(detail);
  if (b.recipient !== zero) lines.push((launch.includes(b.recipient) ? 'Pool' : 'Module') + ' · ' + b.recipient);
  if (b.category) lines.push('Funding category · ' + categoryName(b.category));
  const warning = moduleWarning(b);
  if (warning) lines.push(warning);
  if (b.modules) {
    lines.push(...b.modules.map((address, i) => b.moduleCategories ? categoryName(b.moduleCategories[i]) + ' · ' + address : address));
    const split = fundingSplit(b.moduleCategories);
    if (split) lines.push(split);
    lines.push('Wait after settlement · ' + b.interval / 86400 + ' days');
  }
  return lines.join('\n');
}

export function decisionCopy(decision) {
  const what = {
    paused: 'reinvestment would pause for 30 days',
    proceed: 'reinvestment could proceed',
    approved: 'the proposal would pass',
    rejected: 'the proposal would be rejected'
  };
  return 'If voting closed with this tally, ' + what[decision] + '.';
}

// A skipped ballot keeps every other holder's vote. Without a verified
// snapshot an untouched ballot cannot approve a change or release funding.
export function reviewedTally(b, { choice, result }) {
  if (choice !== null) return result;
  return b.anchored ? tallyEffect(b) : { yes: b.yes, no: b.no, decision: 'rejected', unverified: true };
}

export function tallyLines(b, review) {
  const { yes, no, met, unverified } = reviewedTally(b, review);
  const { affirmative, pause, denominator } = rule(b);
  const counted = affirmative ? 'Yes votes' : 'Turnout';
  const choice = review.choice;
  const contribution = choice === null ? 'No vote added.' :
    'Your vote · ' + votingPower(b.weight) + (choice ? ' for Yes.' : ' for No.');
  if (unverified) return [contribution, 'No verified snapshot. The proposal cannot pass.'];
  const minimum = (affirmative ? 'Minimum Yes' : 'Minimum turnout') +
    ' (' + (100n / denominator) + '%) · ' + votingPower(b.quorum);
  const check = !met ? counted + ' fell short of the minimum.' :
    pause ? (yes > no ? 'Turnout met the minimum and Yes outweighed No.' : 'Yes did not outweigh No.') :
    yes < 2n * no ? 'Yes needed at least twice the weight of No.' :
    counted + ' met the minimum and Yes had at least twice the weight of No.';
  const prior = b.yes || b.no ? ['Earlier Yes · ' + votingPower(b.yes), 'Earlier No · ' + votingPower(b.no)] : [];
  return [...prior, contribution, 'Yes · ' + votingPower(yes), 'No · ' + votingPower(no),
    ...(affirmative ? [] : ['Turnout · ' + votingPower(yes + no)]), minimum, check];
}
