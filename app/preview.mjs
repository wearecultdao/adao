import { vault, treasury, formatCult } from '../lib/vault.mjs';
import { governor, distributor, delegatee } from '../lib/legacy.mjs';
import { describeInvestment, waitTime } from './investment.mjs';
import { alternativeToRebalance, toggle, tradesCult } from '../lib/selection.mjs';

function append(parent, tag, text, name) {
  const node = document.createElement(tag);
  if (name) node.className = name;
  if (text) node.textContent = text;
  parent.append(node);
  return node;
}

function duration(seconds) {
  if (seconds % 3600 === 0) return seconds / 3600 + '-hour';
  if (seconds % 60 === 0) return seconds / 60 + '-minute';
  return seconds + '-second';
}

function displayCult(raw) {
  const text = formatCult(raw);
  if (raw < 10n ** 18n || (text.split('.')[1]?.length ?? 0) <= 4) return text;
  return '≈' + formatCult((raw + 5n * 10n ** 13n) / 10n ** 14n * 10n ** 14n);
}

function moment(seconds) {
  return new Date(seconds * 1000).toLocaleString('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short'
  });
}

function describeProposal(article, entry) {
  const single = entry.actions.length === 1 && entry.actions[0];
  if (entry.kind === 'vote') {
    const line = append(article, 'p', 'The legacy delegatee votes ');
    append(line, 'strong', entry.support ? 'Yes' : 'No');
    if (entry.support) line.append(' on a payment to the dCULT distributor.');
    else if (single.recipient && single.recipient !== distributor) {
      line.append('. Proposed recipient · ' + single.recipient);
    } else line.append('. It only supports a single payment to the dCULT distributor.');
    return;
  }
  if (entry.kind === 'queue') {
    append(article, 'p', 'Start the legacy DAO’s ' + duration(entry.delay) + ' wait before execution.');
  }
  if (single.recipient) {
    const direction = entry.kind === 'queue' ? 'Execution would register ' : 'Register ';
    const recipient = single.recipient === distributor ? 'the dCULT distributor' : single.recipient;
    append(article, 'p', direction + recipient + ' for a future payment. Funding is separate.');
  } else if (single.registration) {
    append(article, 'p', 'The recipient can’t be verified. Execution may fail.', 'note');
  } else {
    append(article, 'p', 'Unverified proposal. Check each call before proceeding.', 'note');
  }
  if (entry.kind === 'execute') append(article, 'p', 'Execution closes ' + moment(entry.expires) + '.');
}

function describe(article, entry) {
  if (['treasury', 'pool', 'round'].includes(entry.kind)) {
    const { title, copy } = describeInvestment(entry);
    append(article, 'h2', title);
    append(article, 'p', copy, entry.counts || entry.decisions ? 'decisions' : '');
    return;
  }
  if (entry.kind === 'stake') {
    append(article, 'h2', entry.forwarded > 0n ? 'Stake idle CULT and harvest rewards' : 'Stake idle CULT');
    const line = append(article, 'p', 'Permanently stake ');
    append(line, 'strong', displayCult(entry.principal) + '\u00a0CULT');
    line.append(' from the community vault.');
    if (entry.forwarded > 0n) {
      const rewards = append(article, 'p', 'Send ');
      append(rewards, 'strong', displayCult(entry.forwarded) + '\u00a0CULT');
      rewards.append(' in rewards to the treasury.');
    }
    return;
  }
  if (entry.kind === 'harvest') {
    append(article, 'h2', 'Harvest vault rewards');
    const line = append(article, 'p', 'Send ');
    append(line, 'strong', displayCult(entry.forwarded) + '\u00a0CULT');
    line.append(' from the community vault to the treasury. The stake stays unchanged.');
    return;
  }
  if (entry.kind === 'request') {
    append(article, 'h2', 'Request distribution');
    const when = entry.afterStake ? 'After staking, submit' : 'Submit';
    append(article, 'p', when + ' proposal #' + entry.id + ' through the community vault. The legacy DAO votes on one payment to dCULT stakers.');
    return;
  }
  const titles = { queue: 'Queue proposal', execute: 'Execute proposal', vote: 'Delegatee vote on proposal' };
  append(article, 'h2', titles[entry.kind] + ' #' + entry.id);
  describeProposal(article, entry);
}

export function renderCounts(container, counts) {
  for (const { title, lines, outcome } of counts) {
    const row = append(container, 'div', '', 'counts');
    append(row, 'strong', title + ' · ' + outcome);
    append(row, 'div', lines.join('\n'));
  }
}

function callDetails(container, entry) {
  const row = append(container, 'div');
  if (entry.counts) renderCounts(row, entry.counts);
  const investment = ['pool', 'treasury', 'round'].includes(entry.kind) && describeInvestment(entry);
  const [name, to, method] = investment ? [investment.name, investment.to, investment.method] : {
    stake: ['Community Vault', vault, 'stakeDonations()'],
    harvest: ['Community Vault', vault, 'harvest()'],
    queue: ['Legacy Governor', governor, 'queue(' + entry.id + ')'],
    execute: ['Legacy Governor', governor, 'execute(' + entry.id + ')'],
    request: ['Community Vault', vault, 'requestDistribution()'],
    vote: ['Legacy delegatee', delegatee, 'vote(' + entry.id + ')']
  }[entry.kind];
  append(row, 'strong', name);
  append(row, 'code', method + '\n' + to);
  if (investment) {
    for (const detail of [...investment.extra, ...(investment.technical ?? [])]) append(row, 'code', detail);
  }
  if (entry.kind === 'stake') append(row, 'div', 'Vault stake · ' + formatCult(entry.principal) + ' CULT');
  if (entry.forwarded > 0n) append(row, 'code', 'Treasury · ' + formatCult(entry.forwarded) + ' CULT\n' + treasury);
  if (entry.kind === 'vote' && entry.weight) append(row, 'div', 'Voting power · ' + formatCult(entry.weight) + '\u00a0dCULT');
  if (entry.kind === 'stake' && entry.weight) {
    append(row, 'span', 'Legacy delegatee after staking · ' + formatCult(entry.weight) + '\u00a0dCULT');
    append(row, 'code', delegatee);
  }
  if (entry.kind === 'request') append(row, 'code', 'Fixed recipient\n' + distributor);
  if (entry.kind === 'execute') append(row, 'span', 'Eligible since ' + moment(entry.eta));
  if (entry.actions) {
    for (const action of entry.actions) {
      append(row, 'div', 'Proposal #' + entry.id + ' would call');
      append(row, 'code', [action.target, action.signature || 'Raw call', action.data, action.value + ' wei'].join('\n'));
      if (action.recipient) append(row, 'code', 'Recipient\n' + action.recipient);
      if (action.registration && !action.recipient) {
        const size = (action.data.length - 2) / 2;
        append(row, 'div', 'Expected one address encoded in 32 bytes. The proposal supplies ' + size + ' bytes.');
      }
    }
  }
}

export function renderPreview(entries, block, { review, connected, retained }) {
  const effects = document.querySelector('#effects');
  const calls = document.querySelector('#calls');
  document.querySelector('#technical').open = false;
  const caption = document.querySelector('#disclaimer');
  const button = document.querySelector('#maintenance-review');
  const status = document.querySelector('#maintenance-status');
  // A refreshed list may have just one, different action left. Never
  // silently select it in place of what the visitor had chosen.
  const multiple = entries.length > 1 || (retained && !retained[0]);
  let flags = entries.map((_, index) => !multiple || !!retained?.[index]);
  let checking = false;
  status.hidden = true;
  effects.replaceChildren();
  const trades = entries.filter(tradesCult);
  const rows = entries.map((entry, i) => {
    const article = append(effects, 'article');
    describe(article, entry);
    const title = article.querySelector('h2').textContent;
    const copy = Array.from(article.querySelectorAll('p:not(.note)'), p => p.textContent);
    const warning = article.querySelector('.note')?.textContent;
    const details = [];
    if (entry.kind === 'pool' || entry.kind === 'treasury') {
      const info = describeInvestment(entry);
      if (entry.kind === 'pool' && entry.action !== 'exit') copy.push(entry.pair);
      copy.push(...info.extra);
      details.push(...(info.technical ?? []));
    }
    if (entry.kind === 'stake' && entry.weight) copy.push('Legacy voting power after staking · ' + formatCult(entry.weight) + ' dCULT');
    if (entry.kind === 'vote' && entry.weight) copy.push('Voting power · ' + formatCult(entry.weight) + ' dCULT');
    if (entry.kind === 'request') details.push('dCULT distributor\n' + distributor);
    if (entry.forwarded > 0n) details.push('Treasury\n' + treasury);
    if (entry.actions) {
      for (const action of entry.actions) {
        if (action.registration && entry.actions.length === 1) continue;
        const effect = action.registration
          ? (action.recipient ? 'Recipient · ' + action.recipient : 'The recipient can’t be verified.')
          : [action.target, action.signature || 'Raw call', action.value + ' wei'].join(' · ');
        // Show unfamiliar calls before the wallet opens, without raw calldata.
        if (entry.kind !== 'vote') append(article, 'p', effect);
        copy.push(effect);
      }
    }
    if (trades.length > 1 && entry === trades[0]) {
      append(article, 'p', 'Choose one CULT trade at a time. Each trade changes the next quote.', 'dependency');
    }
    if (alternativeToRebalance(entries, entry)) {
      append(article, 'p', 'This is an alternative to rebalancing Pool ' + entry.label + '.', 'dependency');
    }
    let input;
    if (multiple) {
      const heading = article.querySelector('h2');
      const label = document.createElement('label');
      input = append(label, 'input');
      input.type = 'checkbox';
      input.dataset.kind = entry.kind;
      label.append(title);
      heading.replaceChildren(label);
      input.onchange = () => {
        flags = toggle(entries, flags, i, input.checked);
        status.hidden = true;
        update();
      };
    }
    // Keep long fractions exact in the review without repeating an amount.
    let description = copy.join('\n');
    for (const raw of [entry.principal, entry.forwarded]) {
      if (raw > 0n && displayCult(raw).startsWith('≈')) {
        description = description.replace(displayCult(raw) + '\u00a0CULT', formatCult(raw) + '\u00a0CULT');
      }
    }
    return { input, entry, title, description, warning, details: details.join('\n') };
  });
  const selected = () => rows.filter((_, i) => flags[i]);
  function update() {
    const wallet = connected();
    const selection = selected();
    const count = selection.length;
    for (const [i, row] of rows.entries()) {
      if (!row.input) continue;
      row.input.checked = flags[i];
      row.input.disabled = checking;
    }
    button.hidden = !wallet?.mainnet;
    button.disabled = !count || checking;
    button.setAttribute('aria-busy', String(checking));
    button.textContent = checking ? 'Checking…' : count > 1 ? 'Run ' + count + ' calls' : 'Run';
    caption.textContent = !count ? 'Choose one or more actions.'
      : count > 1 ? 'One transaction. If one call fails, all changes roll back.'
      : multiple ? 'One action selected.' : '';
    if (!wallet && count) caption.textContent = count > 1
      ? count + ' calls · One transaction\nConnect your wallet to continue.'
      : 'Connect your wallet to continue.';
    if (wallet && !wallet.mainnet) caption.textContent = 'Select Ethereum mainnet in your wallet.';
    caption.hidden = !caption.textContent;
    calls.replaceChildren();
    // Retain the technical record without exposing a disclosure in the UI.
    for (const row of count ? selection : rows) {
      if (!wallet?.mainnet) callDetails(calls, row.entry);
      else if (row.entry.counts) renderCounts(calls, row.entry.counts);
    }
    if (calls.childElementCount) calls.prepend('Block ' + block.toLocaleString('en-US'));
  }
  const firstArticle = effects.firstElementChild;
  button.onclick = async event => {
    if (!event.isTrusted) return;
    const wallet = connected();
    const choice = selected();
    if (checking || !wallet?.mainnet || !choice.length || effects.inert) return;
    checking = true;
    status.hidden = true;
    update();
    const current = () => effects.firstElementChild === firstArticle && wallet === connected();
    try {
      await review(choice, wallet, event);
    } catch {
      if (current()) {
        status.hidden = false;
        status.textContent = choice.length > 1
          ? 'We couldn’t verify these calls together. Check again or select fewer actions.'
          : 'This action couldn’t be verified. Check again.';
      }
    } finally {
      checking = false;
      if (effects.firstElementChild === firstArticle) update();
    }
  };
  update();
  return { update, busy: () => checking, selection: () => selected().map(row => row.entry) };
}

export function outcomeLabel(entry, status) {
  if (status === 'empty') return 'No longer needed';
  if (status === 'changed') return 'Details changed. Check again.';
  const ok = status === 'success';
  switch (entry.kind) {
    case 'round':
    case 'pool':
    case 'treasury': return ok ? describeInvestment(entry).effect : 'This call would fail';
    case 'request': return ok ? 'Proposal would be submitted for a vote' : 'Submission would fail';
    case 'vote': return ok ? 'The delegatee’s ' + (entry.support ? 'Yes' : 'No') + ' vote would be recorded' : 'Vote would fail';
    case 'queue': return ok ? 'Proposal would be queued' : 'Queueing would fail';
    case 'execute': return ok ? 'Proposal would be executed' : 'Execution would fail';
    case 'stake': return ok ? 'CULT would be staked' : 'Staking would fail';
    case 'harvest': return ok ? 'Rewards would reach the treasury' : 'Harvesting would fail';
  }
}

export function legacyVoteResult({ weight, quorum }) {
  if (weight < quorum) {
    return 'With this vote alone, the proposal would fail. The legacy DAO requires at least ' +
      formatCult(quorum) + '\u00a0dCULT voting Yes.';
  }
  return 'This vote would meet the legacy minimum. Yes must still outweigh No when voting closes.';
}

// This is a forecast. The next action needs its own on-chain eligibility check.
export function forecast(entry, outcome) {
  if (entry.kind === 'request') {
    if (!outcome) return 'We couldn’t verify the later delegatee vote.';
    if (outcome === 'failed') return 'The delegatee’s vote would fail when voting opens.';
    return 'The delegatee would vote Yes with ' + formatCult(outcome.weight) +
      ' dCULT. ' + legacyVoteResult(outcome);
  }
  if (entry.kind === 'queue') {
    if (!outcome) return 'We couldn’t verify later execution.';
    return 'After ' + waitTime(entry.delay) + (outcome === 'failed'
      ? ', execution would fail. The proposal would stay queued.'
      : ', execution would be possible under current conditions.');
  }
  return '';
}
