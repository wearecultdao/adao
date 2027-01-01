// Keep arbitrary addresses visible. Only known pool recipients can use a
// shorter label, and the full address remains in transaction details.
import { launch } from '../lib/deployment.mjs';
import { moduleWarning, poolName, reviewText, short, wording } from '../lib/ballots.mjs';

export function decisionReview(item) {
  const known = (item.modules ?? [item.recipient]).filter(address => launch.includes(address));
  const warning = moduleWarning(item);
  const copy = wording(item);
  const lines = reviewText(item).split('\n').filter(line => line !== warning);
  if (item.action === 2) lines[1] = 'Planned trade · ' + copy.detail;
  if (item.action === 3 && item.exitBps === 10000) lines[1] = copy.detail.replace(/^Retire /, 'Permanently retire ');
  if (item.action === 3 && item.exitBps < 10000) lines.push(copy.summary);
  const details = [];
  for (const pool of known) {
    // Never abbreviate the actual trustee addresses, even if a nominee
    // happens to match a pool contract.
    const row = lines.findIndex(line => ['Pool', 'Standard', 'Stable'].some(label => line === label + ' · ' + pool));
    if (row < 0) continue;
    lines[row] = lines[row].replace(pool, short(pool)).replace('Pool · ', poolName(pool) + ' · ');
    details.push(poolName(pool) + ' · ' + pool);
  }
  return { facts: lines.join('\n'), warning, details: details.join('\n') };
}
