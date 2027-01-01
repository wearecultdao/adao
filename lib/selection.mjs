// Rebalancing replaces this module's position, deploys its idle funds and
// resets the range clock. Collecting fees first remains a separate choice.
function replaces(move, entry) {
  return move.kind === 'pool' && move.action === 'rebalance' &&
    entry.kind === 'pool' && (entry.action === 'add' || entry.action === 'observe') &&
    move.pool.toLowerCase() === entry.pool.toLowerCase();
}

// Both launch modules buy against the same reserves the Treasury sells
// against. Each amount was previewed separately, before any of the trades.
export function tradesCult({ kind, action, details }) {
  return (kind === 'treasury' && action === 'execute') ||
    (kind === 'pool' && (action === 'fees' || (action === 'exit' && details?.vaultReceived > 0n)));
}

function conflicts(a, b) {
  return a !== b && (replaces(a, b) || replaces(b, a) || (tradesCult(a) && tradesCult(b)));
}

export function alternativeToRebalance(entries, entry) {
  if (entry.kind !== 'pool') return false;
  for (const other of entries) if (replaces(other, entry)) return true;
  return false;
}

// The caller chooses which public calls to run, never the outcome of a vote.
export function defaults(entries) {
  const firstTrade = entries.find(tradesCult);
  return entries.map(entry => entry.kind !== 'request' && entry.action !== 'notice' &&
    (!tradesCult(entry) || entry === firstTrade) && !alternativeToRebalance(entries, entry));
}

export function permitted(entries, selection, index, completed = new Set()) {
  const current = entries[index];
  if (completed.has(current) || alternativeToRebalance(completed, current)) return false;
  if (current.afterFinalize) return completed.has(current.afterFinalize);
  return !current.afterStake ||
    entries.some((entry, i) => i < index && entry.kind === 'stake' && (selection[i] || completed.has(entry)));
}

export function toggle(entries, selection, index, included, completed) {
  const next = [...selection];
  next[index] = included && permitted(entries, selection, index, completed);
  if (next[index]) {
    entries.forEach((entry, i) => {
      if (conflicts(entry, entries[index])) next[i] = false;
    });
  }
  return next.map((enabled, i) => enabled && permitted(entries, next, i, completed));
}

export function chosen(entries, selection, completed) {
  const active = entries.filter((_, i) => selection[i] && permitted(entries, selection, i, completed));
  // Scripts can supply raw flags without using toggle. Never pick a winner
  // for a conflicting pair. The caller checks that every requested key survived.
  return active.filter(entry => !active.some(other => conflicts(entry, other)));
}

// A fresh instance belongs to one open review. Reference identity distinguishes
// otherwise similar actions on different pools or proposals.
export function reviewSelection(entries) {
  const completed = new Set();
  let selected = defaults(entries);
  return {
    completed,
    selected: i => selected[i],
    permitted: i => permitted(entries, selected, i, completed),
    toggle(i, enabled) {
      selected = toggle(entries, selected, i, enabled, completed);
    },
    // An updated amount supersedes the previous pending call. Keep its
    // selection and leave the rest of the visitor's choices alone.
    prepend(entry, previous) {
      const i = entries.indexOf(previous);
      const include = i < 0 ? true : selected.splice(i, 1)[0];
      if (i >= 0) entries.splice(i, 1);
      entries.unshift(entry);
      selected.unshift(include);
    },
    batch() {
      const remaining = chosen(entries, selected, completed);
      // A new eth_call starts from the chain again. Replay a previous deposit
      // only when its dependent request was explicitly selected.
      if (remaining.some(entry => entry.afterStake)) {
        const deposit = entries.find(entry => entry.kind === 'stake' && completed.has(entry));
        if (deposit) remaining.unshift(deposit);
      }
      return remaining;
    },
    record(batch, outcomes) {
      if (outcomes.length !== batch.length) throw new Error('Incomplete simulation');
      const stake = batch.findIndex(entry => entry.kind === 'stake');
      const results = new Map();
      batch.forEach((entry, index) => {
        if (completed.has(entry)) return;
        const status = entry.afterStake && outcomes[stake] !== 'success' ? 'changed' : outcomes[index];
        if (status === 'success') {
          completed.add(entry);
          selected[entries.indexOf(entry)] = false;
          // Completion unlocks every approved exit. Keep separately quoted
          // exchanges in separate steps, including in the local rehearsal.
          entries.forEach((next, i) => {
            if (next.afterFinalize === entry)
              selected[i] = !entries.some((other,j) => selected[j] && conflicts(next,other));
          });
        }
        results.set(entry, status);
      });
      return results;
    }
  };
}
