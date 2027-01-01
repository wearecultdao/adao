import { poolName } from '../lib/ballots.mjs';
import { rule } from '../lib/community.mjs';

export const zero = '0x' + '0'.repeat(40);

export function draftChoices(items) {
  return items.flatMap(item => {
    const {action, recipient, trustee} = item;
    const pool = recipient && recipient !== zero ? poolName(recipient) : '';
    const minimum = Number(100n / rule(item).denominator);
    const make = (label, clear = false) => ({ item, label, clear, minimum });
    if (action === 0) return [make(pool ? 'Nominate ' + pool + ' again' : 'Nominate a module')];
    if (action === 1) return [make('Delist ' + pool)];
    if (action === 3) return [make((item.minBps ? 'Withdraw part of ' : 'Withdraw all of ') + pool)];
    if (action === 6) return [make('Set the reinvestment wait to ' + item.interval / 86400 + ' days')];
    const seat = ' the ' + (trustee.slot ? 'second ' : 'first ') + (pool || 'nomination') + ' trustee';
    if (trustee.previous === zero) return [make('Appoint' + seat)];
    return [make('Replace' + seat), make('Remove' + seat, true)];
  }).sort((a, b) => a.minimum - b.minimum || a.item.action - b.item.action);
}

export function shareBps(input, minBps) {
  const match = /^(\d{1,2})(?:\.(\d{1,2}))?$/.exec(input.trim());
  if (!match) return;
  const bps = Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0'));
  if (bps >= minBps && bps <= 1000) return bps;
}
