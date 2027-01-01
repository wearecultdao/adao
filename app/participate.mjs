import { setupStaking } from './staking.mjs';
import { setupVoting } from './voting.mjs';
import { setupProposing } from './proposal.mjs';
import { setupNominations } from './nomination-view.mjs';
import { setupTrustees } from './trustee-view.mjs';
import { setupInvitation } from './invitation.mjs';
import { readMainnet } from '../lib/rpc.mjs';
import { readMaintenance, maintenanceEntries, sameMaintenance } from '../lib/maintenance.mjs';
import { renderPreview, forecast } from './preview.mjs';
import { maintenanceTransaction, preflight } from './mainnet.mjs';
import { simulateBatch, simulateDelay, simulateVote } from '../lib/batch.mjs';
import { reviewTransaction } from './transaction.mjs';
import { connectedWallet } from './wallet.mjs';

if (['localhost', '127.0.0.1'].includes(location.hostname) && (location.search || location.hash)) {
  history.replaceState(null, '', location.pathname);
}
const byId = id => document.getElementById(id);
const page = byId('participation');
const tools = page.querySelector('.tools');
new ResizeObserver(() => {
  if (!page.hidden) page.style.setProperty('--tools-height', tools.offsetHeight + 'px');
}).observe(tools);
const actions = byId('actions');
const detail = byId('detail');
const maintain = byId('maintain');
const retry = byId('retry');
const recheck = byId('maintenance-refresh');
let current, pending, preview, revision = 0;
const fresh = () => current && Date.now() - current.checked < 30000;

function focusOn(element) {
  if (page.hidden) return;
  window.scrollTo(0, 0);
  element.focus({ preventScroll: true });
}

function returnTo(link) {
  return () => {
    actions.hidden = false;
    focusOn(byId(link).hidden ? byId('title') : byId(link));
    if (!fresh()) refresh(true);
  };
}
const trustees = setupTrustees({ focusOn, onExit: returnTo('manage'), onChange: () => refresh(true, true) });
const proposing = setupProposing({ focusOn, onExit: id => returnTo(id)(), onChange() {
  nominations.refresh(true);
  staking.refresh(true);
  refresh(true, true);
} });
const voting = setupVoting({ focusOn, onExit: returnTo('vote') });
const staking = setupStaking({ focusOn, onHolder: voting.holder, onExit: returnTo('personal'),
  onChange() { proposing.refresh(true); refresh(true, true); }
});
const nominations = setupNominations({ onChange() {
  proposing.refresh(true);
  trustees.refresh(true);
  staking.refresh(true);
  refresh(true, true);
} });

function showState(message, available, checking = false) {
  byId('status').hidden = !message;
  byId('message').textContent = message;
  retry.hidden = checking || !message;
  retry.querySelector('span').textContent = current?.missing.length ? 'Try again' : 'Check again';
  maintain.hidden = !available;
}

function describe(data) {
  const missing = data.missing.filter(key => key !== 'rights' || !data.missing.includes('stake'));
  if (!data.entries.length && ['stake', 'harvest', 'legacy', 'treasury', 'pools'].every(key => missing.includes(key))) return 'We couldn’t check Ethereum.';
  if (data.missingProofs?.length) {
    if (missing.length > 1) return 'Some checks are unavailable. We couldn’t retrieve all required Ethereum proofs.';
    return missing[0] === 'round' ? 'The proposal snapshot needs an Ethereum proof. We couldn’t retrieve it.'
      : 'The treasury needs an Ethereum proof. We couldn’t retrieve it.';
  }
  if (missing.length > 1) return 'Some maintenance checks are unavailable.';
  if (missing.includes('stake')) return 'We couldn’t check the vault’s idle CULT.';
  if (missing.includes('harvest')) return 'We couldn’t check the vault’s rewards.';
  if (missing.includes('legacy')) return 'We couldn’t check the legacy DAO.';
  if (missing.includes('pools')) return 'We couldn’t check the pools.';
  if (missing.includes('round')) return 'We couldn’t check this DAO’s proposal round.';
  if (missing.includes('treasury')) return 'We couldn’t verify the treasury’s next step.';
  if (missing.includes('rights')) return 'We couldn’t check what staking would unlock.';
  if (data.stake?.state === 'blocked') return 'The vault can’t stake its CULT right now.';
  if (data.harvest?.state === 'blocked' && !data.stake?.forwarded) return 'The vault can’t harvest rewards right now.';
  return data.entries.length ? '' : 'No maintenance due right now.';
}

async function check(quiet, version) {
  if (!quiet) showState('Checking for maintenance…', false, true);
  try {
    const data = await readMaintenance();
    if (version !== revision) return;
    const entries = maintenanceEntries(data).filter(entry => !entry.afterStake && !entry.afterFinalize);
    current = { ...data, entries, checked: Date.now() };
  } catch {
    if (version !== revision) return;
    current = { missing: ['stake', 'harvest', 'legacy', 'treasury', 'pools'], entries: [], checked: Date.now() };
  }
  showState(describe(current), current.entries.length > 0);
}

function refresh(quiet = false, force = false) {
  // A receipt supersedes a read that started before confirmation.
  if (force || !pending) {
    const request = check(quiet, ++revision);
    pending = request;
    request.finally(() => { if (pending === request) pending = null; });
  }
  return pending;
}

const invitationLink = byId('replay');
let resumeAt = 0;
function enter(reason) {
  page.hidden = false;
  page.classList.toggle('arrive', reason === 'first');
  if (reason === 'replay') {
    invitationLink.focus({ preventScroll: true });
    window.scrollTo(0, resumeAt);
    recheckIfVisible();
    return;
  }
  if (!fresh()) refresh();
  focusOn(byId('title'));
}

const replay = setupInvitation({ enter });
invitationLink.onclick = event => {
  event.preventDefault();
  if (page.hidden || document.querySelector('dialog[open]')) return;
  resumeAt = window.scrollY;
  page.hidden = true;
  replay();
};
retry.onclick = () => { refresh(); focusOn(byId('title')); };

async function later(entries, index) {
  const entry = entries[index];
  if (!['request', 'queue'].includes(entry.kind)) return '';
  const followUp = entry.kind === 'request' ? simulateVote : simulateDelay;
  const result = await readMainnet({ after: ctx => followUp(ctx, entries, index) }).catch(() => undefined);
  return forecast(entry, result?.after);
}

async function review(selection, wallet, event) {
  const session = preview;
  const entries = selection.map(row => row.entry);
  const valid = () => {
    if (!session || session !== preview || detail.hidden || page.hidden || wallet !== connectedWallet()) return false;
    const selected = session.selection();
    return entries.length === selected.length && entries.every((entry, i) => entry === selected[i]);
  };
  if (!valid()) return;
  const multiple = entries.length > 1;
  const { tx } = maintenanceTransaction(wallet, entries);
  // Instrumented calls detect no-ops. The separate strict call verifies the
  // actual wallet payload, with the same sender and the same reviewed order.
  async function effectsMatch() {
    const { outcomes } = await readMainnet({ outcomes: ctx => simulateBatch(ctx, entries) });
    return valid() && outcomes.every(status => status === 'success');
  }
  const [, forecasts] = await Promise.all([
    preflight(tx, effectsMatch),
    Promise.all(entries.map((_, i) => later(entries, i)))
  ]);
  if (!valid() || document.querySelector('dialog[open]')) return;
  const title = multiple ? entries.length + ' calls · One transaction' : selection[0].title;
  const descriptions = selection.map((item, i) => {
    const forecast = forecasts[i];
    const warning = forecast.includes('execution would fail')
      ? item.warning?.replace(' Execution may fail.', '') : item.warning;
    const caution = forecast && (warning || /would fail|couldn’t verify/.test(forecast));
    return {
      title: item.title,
      text: [item.description, !caution && forecast].filter(Boolean).join('\n'),
      warning: [warning, caution && forecast].filter(Boolean).join('\n')
    };
  });
  return reviewTransaction({
    wallet, title, stillCurrent: valid, description: multiple ? descriptions : descriptions[0].text, maintenance: entries,
    warning: multiple ? undefined : descriptions[0].warning,
    reviewDetails: selection.flatMap((item, i) => item.details
      ? [(multiple ? (i + 1) + '. ' + item.title + '\n' : '') + item.details] : []).join('\n\n'),
    async recheck() {
      if (!valid()) return false;
      const snapshot = await readMaintenance();
      const available = maintenanceEntries(snapshot);
      if (!valid() || !entries.every(entry => available.some(item => sameMaintenance(entry, item)))) return false;
      return effectsMatch();
    },
    onConfirmed() {
      current = undefined;
      trustees.refresh(true);
      nominations.refresh(true);
      proposing.refresh(true);
      staking.refresh(true);
      if (!detail.hidden) return reloadDetail();
      return refresh(true, true);
    }
  }, event);
}

function render(previous, background = false) {
  if (!current?.entries.length) {
    preview = undefined;
    actions.hidden = false;
    detail.hidden = true;
    return focusOn(byId('title'));
  }
  page.classList.remove('arrive');
  const retained = previous && current.entries.map(entry => previous.some(old => sameMaintenance(old, entry)));
  preview = renderPreview(current.entries, current.block, { review, connected: connectedWallet, retained });
  preview.snapshot = current;
  const warning = byId('maintenance-warning');
  warning.textContent = describe(current);
  warning.hidden = !warning.textContent;
  actions.hidden = true;
  detail.hidden = false;
  if (!background) focusOn(byId('preview-title'));
}

async function reloadDetail(background = false) {
  if (background) {
    const session = preview;
    if (!session?.selection || session.busy() || pending) return;
    const before = session.snapshot;
    await refresh(true);
    if (session !== preview || detail.hidden || !current) return;
    if (session.busy() || document.querySelector('dialog[open]')) {
      current.checked = 0;
      return;
    }
    if (before && describe(before) === describe(current) &&
        before.entries.length === current.entries.length &&
        before.entries.every((entry,i) => sameMaintenance(entry, current.entries[i]))) return;
    return render(session.selection(), true);
  }
  const previous = preview?.selection?.() ?? [];
  const prior = preview = {};
  recheck.disabled = true;
  recheck.textContent = 'Checking…';
  byId('effects').inert = true;
  await refresh(true, true);
  recheck.disabled = false;
  recheck.textContent = 'Check again';
  byId('effects').inert = false;
  if (preview === prior) render(previous);
}

maintain.onclick = async () => {
  if (!fresh() || pending) await refresh();
  if (!page.hidden && !actions.hidden) render();
};
recheck.onclick = () => reloadDetail();
byId('back').onclick = () => {
  preview = undefined;
  detail.hidden = true;
  returnTo('maintain')();
};

document.addEventListener('walletchange', () => preview?.update?.());
document.addEventListener('transactionrefresh', () => {
  // Rebuild from mainnet after a manual check. Clearing a reminder
  // cannot prove inclusion or trigger a subsequent transaction.
  if (!byId('proposal').hidden) byId('proposal-back').click();
  if (!byId('voting').hidden) byId('vote-back').click();
  nominations.refresh(true);
  proposing.refresh(true);
  if (byId('pool-view').hidden) trustees.refresh(true);
  else byId('pool-refresh').click();
  staking.recheck();
  if (detail.hidden) refresh(true, true);
  else reloadDetail();
});
document.addEventListener('keydown', event => {
  if (event.defaultPrevented || page.hidden || event.key !== 'Escape' || document.querySelector('dialog[open]')) return;
  if (!detail.hidden) byId('back').click();
  else if (!byId('staking').hidden) byId('holder-back').click();
  else if (!byId('voting').hidden) byId('vote-back').click();
  else if (!byId('proposal').hidden) byId('proposal-back').click();
  else if (!byId('pool-view').hidden) byId('pool-back').click();
});

function recheckIfVisible() {
  if (page.hidden || document.hidden || document.querySelector('dialog[open]')) return;
  trustees.refresh();
  if (!actions.hidden || (!byId('proposal').hidden && !byId('own-nominations').hidden)) nominations.refresh();
  if (!actions.hidden || !byId('proposal').hidden) proposing.refresh();
  if (!detail.hidden && !fresh()) reloadDetail(true);
  if (!byId('voting').hidden) voting.refresh();
  if (!byId('staking').hidden) staking.refresh();
  if (!actions.hidden) {
    if (!fresh()) refresh(true);
    staking.refresh();
  }
}
document.addEventListener('visibilitychange', recheckIfVisible);
// Each view throttles its own reads to 30s. A shorter local timer keeps a
// slow RPC response from accidentally skipping a whole refresh interval.
setInterval(recheckIfVisible, 10000);
