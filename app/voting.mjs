import { connectedWallet } from './wallet.mjs';
import { reviewTransaction } from './transaction.mjs';
import { governor } from '../lib/treasury.mjs';
import { missingProof } from '../lib/rpc.mjs';
import { communityBallots, simulateCommunityVote, rule } from '../lib/community.mjs';
import { votingPower, wording, ruleCopy, time, categoryName, fundingSplit } from '../lib/ballots.mjs';
import { decisionReview } from './governance-review.mjs';

const el = id => document.getElementById(id);
const view = el('voting');
const link = el('vote');
const retry = el('vote-retry');
const reload = el('vote-refresh');
const list = el('ballots');
const reviewed = el('reviewed-votes');

function node(tag, text, className) {
  const n = document.createElement(tag);
  if (text != null) n.textContent = text;
  if (className) n.className = className;
  return n;
}

function timing(b) {
  if (!b.anchored && b.action === 2) return 'The first vote opens a seven-day ballot. Verify the snapshot by ' + time(b.closesAt) + '.';
  return 'Voting ends ' + time(b.closesAt) + '.';
}

function detailsFor(b, sharedWeight) {
  const details = node('details');
  details.hidden = true;
  const line = text => details.append(node('p', text));
  const address = (label, value) => {
    const row = node('p', label);
    row.append(node('code', value));
    details.append(row);
  };
  details.append(node('summary', 'Proposal #' + b.id + ' · Details'));
  line(timing(b));
  line(wording(b).detail);
  if (b.description) {
    line('Proposer’s reason');
    details.append(node('blockquote', b.description));
  }
  if (!b.anchored) line('The first vote verifies the snapshot.');
  const counts = node('dl');
  function count(label, amount) {
    const row = node('div');
    row.append(node('dt', label), node('dd', votingPower(amount)));
    counts.append(row);
  }
  count('Yes', b.yes);
  count('No', b.no);
  count(rule(b).affirmative ? 'Minimum Yes' : 'Minimum turnout', b.quorum);
  details.append(counts);
  line(ruleCopy(b));
  line('The vault cannot vote. It counts for up to 20% of the voting basis.');
  if (!sharedWeight) line('Your vote · ' + votingPower(b.weight));
  line('Your lower balance counts. At block ' + b.snapshotBlock.toLocaleString('en-US') +
    ' you held ' + votingPower(b.historical) + '. You now hold ' + votingPower(b.current) + '.');
  if (BigInt(b.recipient)) address('Module', b.recipient);
  if (b.category) line('Funding category · ' + categoryName(b.category));
  if (b.moduleCode) address('Proposed code hash', b.moduleCode);
  if (b.currentCode && b.currentCode !== b.moduleCode) address('Current code hash', b.currentCode);
  if (b.action === 0) {
    if (b.category !== b.currentCategory) line('Current category · ' + categoryName(b.currentCategory));
    line('Registry interface check · ' + (b.managed ? 'Passed' : 'Failed'));
    line('Governor, vault and staking destination · ' + (b.compatible ? 'Match' : 'Couldn’t confirm'));
  }
  if (b.trustee) {
    for (const [label, value] of [['Current trustee', b.trustee.previous], ['Proposed trustee', b.trustee.next],
      ['Other seat, unchanged', b.trustee.other]]) {
      if (BigInt(value)) address(label, value);
      else line(label + ' · Vacant');
    }
  }
  if (b.modules) {
    b.modules.forEach((pool, i) => address(categoryName(b.moduleCategories[i]) + ' module', pool));
    const split = fundingSplit(b.moduleCategories);
    if (split) line(split);
    line('Wait after settlement · ' + b.interval / 86400 + ' days');
  }
  if (b.proposer) address('Proposed by', b.proposer);
  return details;
}

function status(message = '', warning = false) {
  el('vote-status').textContent = message;
  el('vote-status').classList.toggle('caution', warning);
  el('vote-status').hidden = !message;
}

export function setupVoting({ focusOn, onExit }) {
  let owner, report, checked, revision = 0;
  const done = new Set();

  function clear() {
    ++revision;
    owner = report = checked = undefined;
    link.hidden = retry.hidden = reload.hidden = view.hidden = true;
    list.replaceChildren();
    reviewed.replaceChildren();
    done.clear();
    status();
  }
  const proofMessage = 'We couldn’t retrieve proof of your voting power.';
  let proofUnavailable = false;
  async function discover(background = false) {
    const wallet = connectedWallet();
    if (!wallet?.mainnet) return;
    const version = ++revision;
    if (!background) retry.hidden = reload.hidden = true;
    if (!view.hidden && !background) {
      status('Checking voting power…');
      el('vote-mode').textContent = '';
      list.replaceChildren();
      reviewed.replaceChildren();
    }
    try {
      const data = await communityBallots(wallet.address);
      if (revision !== version || connectedWallet() !== wallet) return;
      const same = background && report && !report.missing.length && !data.missing.length &&
        JSON.stringify(report.ballots, bigintText) === JSON.stringify(data.ballots, bigintText);
      owner = wallet;
      report = data;
      proofUnavailable = !!data.missingProofs?.length;
      checked = Date.now();
      link.hidden = !data.ballots.length;
      retry.hidden = !link.hidden || !data.missing.length;
      if (same) return;
    } catch (error) {
      if (revision !== version || connectedWallet() !== wallet) return;
      proofUnavailable = missingProof(error);
      report = undefined;
      link.hidden = true;
      retry.hidden = false;
    }
    retry.textContent = proofUnavailable ? proofMessage + ' Try again.' : 'Couldn’t check voting. Try again.';
    if (!view.hidden) render();
  }

  // A successful holder read is the only trigger for personal mainnet discovery.
  function holder(data) {
    if (!view.hidden) return;
    if (data?.dcult > 0n) discover();
    else clear();
  }
  function open() {
    if (!view.hidden || !report || link.hidden || owner !== connectedWallet()) return;
    el('participation').classList.remove('arrive');
    el('actions').hidden = true;
    view.hidden = false;
    done.clear();
    el('vote-mode').textContent = '';
    if (Date.now() - checked >= 30000) discover();
    else {
      ++revision;
      render();
    }
    focusOn(el('voting-title'));
  }

  function render(latest) {
    list.replaceChildren();
    reviewed.replaceChildren();
    const ballots = report?.ballots ?? [];
    const missing = !report || report.missing.length > 0;
    const openBallots = ballots.filter(b => !done.has(b.id));
    const sharedWeight = openBallots.length > 0 && openBallots.every(b => b.weight === openBallots[0].weight);
    el('vote-mode').textContent = sharedWeight ? 'Voting power · ' + votingPower(openBallots[0].weight) : '';
    for (const b of ballots) {
      if (done.has(b.id)) reviewed.append(receipt(b));
      else list.append(article(b, sharedWeight));
    }
    reload.hidden = !missing && !!ballots.length;
    status(proofUnavailable ? proofMessage : missing ? 'We couldn’t verify every ballot.' : !ballots.length
      ? 'No open votes for this wallet.' : '', missing);
    if (latest) {
      const active = (done.has(latest.id) ? reviewed : list).querySelector('[data-id="' + latest.id + '"]');
      const focus = active.querySelector(done.has(latest.id) ? 'summary' : 'h2');
      focus.focus({ preventScroll: true });
      active.scrollIntoView({ block: 'nearest' });
    }
  }

  function receipt(b) {
    const item = node('details');
    item.dataset.id = b.id;
    item.append(node('summary', 'Proposal #' + b.id + ' · Set aside'), node('p', wording(b).question));
    item.append(node('p', 'You can still vote while the ballot is open.'));
    if (b.anchored) item.append(node('p', 'Yes · ' + votingPower(b.yes) + '\nNo · ' + votingPower(b.no), 'vote-tally'));
    const undo = node('button', 'Return to ballot');
    undo.onclick = () => { done.delete(b.id); render(b); };
    item.append(undo);
    return item;
  }

  function article(b, sharedWeight) {
    const copy = wording(b);
    const art = node('article');
    art.dataset.id = b.id;
    const title = node('h2', copy.question);
    title.tabIndex = -1;
    title.id = 'question-' + b.id;
    art.setAttribute('aria-labelledby', title.id);
    art.append(node('p', 'Proposal #' + b.id + ' · ' + timing(b), 'vote-meta'), title);
    // Show the binding fields before either vote button. The first line is
    // already the heading. Keep any proposer-supplied copy separate.
    const { facts, warning } = decisionReview(b);
    const terms = facts.split('\n').slice(1);
    if (b.action === 6) terms.push(copy.detail);
    if (b.action === 5) terms.push('Either nomination trustee can nominate a module without holding dCULT.');
    if (b.trustee) terms.push('Other seat, unchanged · ' + (BigInt(b.trustee.other) ? b.trustee.other : 'Vacant'));
    for (const term of terms) art.append(node('p', term));
    if (!b.anchored && b.action !== 2) art.append(node('p', 'The first vote verifies the snapshot.', 'vote-meta'));
    if (b.description) {
      art.append(node('p', 'Proposer’s reason', 'vote-meta'), node('blockquote', b.description));
    }
    if (warning) art.append(node('p', warning, 'caution'));
    const { affirmative, denominator } = rule(b);
    const tally = [];
    if (!sharedWeight) tally.push('Your vote · ' + votingPower(b.weight));
    if (b.yes || b.no) tally.push('Yes · ' + votingPower(b.yes) + '   No · ' + votingPower(b.no));
    tally.push((affirmative ? 'Minimum Yes' : 'Minimum turnout') + ' · ' +
      votingPower(b.quorum) + ' (' + (100n / denominator) + '%)');
    tally.push(ruleCopy(b), 'You can only vote once. Yes or No opens ' + owner.name + ' for confirmation.');
    art.append(node('p', tally.join('\n'), 'vote-meta'));
    const choices = node('div', null, 'vote-options');
    choices.setAttribute('role', 'group');
    choices.setAttribute('aria-labelledby', title.id);
    for (const [label, choice] of [[copy.yes ?? 'Yes', true], [copy.no ?? 'No', false], ['Set aside for now', null]]) {
      const button = node('button', label);
      if (choice !== null) {
        button.className = 'primary';
        button.setAttribute('aria-haspopup', 'dialog');
      } else {
        button.className = 'set-aside';
      }
      button.onclick = event => choose(b, choice, choices, event);
      choices.append(button);
    }
    art.append(choices, detailsFor(b, sharedWeight));
    return art;
  }

  async function choose(b, choice, choices, event) {
    const wallet = connectedWallet();
    if (!wallet?.mainnet || wallet !== owner || view.hidden || done.has(b.id) || !choices.isConnected) return;
    if (choice === null) {
      done.add(b.id);
      render(b);
      return;
    }
    if (!event.isTrusted || event.currentTarget.disabled) return;
    const version = ++revision;
    const current = () => revision === version && !view.hidden && choices.isConnected && connectedWallet() === wallet;
    const buttons = [...view.querySelectorAll('button:not(#vote-back)')];
    buttons.forEach(button => { button.disabled = true; });
    try {
      status('Checking the vote on Ethereum…');
      const result = await simulateCommunityVote(wallet.address, b.id, choice, b);
      if (!current()) return;
      if (result.state !== 'simulated') {
        choices.replaceChildren(node('p', result.state === 'changed'
          ? 'The ballot or your balance changed. Check again before voting.'
          : 'This vote is no longer available.', 'caution'));
        report = { ...report, missing: [...report.missing, b.id] };
        checked = 0;
        status();
        reload.hidden = false;
        return;
      }
      status();
      const copy = wording(b);
      const label = choice ? copy.yes ?? 'Yes' : copy.no ?? 'No';
      const { facts, warning, details } = decisionReview(b);
      await reviewTransaction({
        wallet, to: governor, data: result.data, stillCurrent: current,
        title: 'Proposal #' + b.id + ' · ' + label,
        warning, reviewDetails: details,
        description: [facts, ruleCopy(b), timing(b),
          'Your vote · ' + votingPower(result.weight) + '. You can only vote once.'].filter(Boolean).join('\n'),
        async recheck() {
          if (!current()) return false;
          // The proof path can grow with the block height. Revalidate the
          // decision and weight here. The shared check calls the original bytes.
          const next = await simulateCommunityVote(wallet.address, b.id, choice, b);
          return current() && next.state === 'simulated' && next.choice === choice && next.weight === result.weight;
        },
        onConfirmed() {
          if (connectedWallet() !== wallet) return;
          discover();
        }
      }, event);
    } catch (error) {
      if (!current()) return;
      status((missingProof(error) ? proofMessage : 'We couldn’t verify this vote.') + ' Nothing was sent.', true);
      reload.hidden = false;
    } finally {
      buttons.forEach(button => { button.disabled = false; });
    }
  }

  function bigintText(key, value) { return typeof value === 'bigint' ? value.toString() : value; }
  function refresh() {
    if (view.hidden || Date.now() - checked < 30000 || view.querySelector('button:disabled')) return;
    checked = Date.now();
    return discover(true);
  }
  retry.onclick = () => discover();
  reload.onclick = () => { done.clear(); discover(); };
  link.onclick = open;
  el('vote-back').onclick = () => {
    ++revision;
    view.hidden = true;
    done.clear();
    list.replaceChildren();
    reviewed.replaceChildren();
    onExit();
    if (Date.now() - checked >= 30000) discover();
  };
  document.addEventListener('walletchange', () => {
    const wasOpen = !view.hidden;
    clear();
    if (wasOpen) onExit();
  });
  clear();
  return { holder, open, reset: clear, refresh };
}
