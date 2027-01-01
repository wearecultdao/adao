import { readMainnet } from './rpc.mjs';
import { readHolder, simulateHolder } from './holder.mjs';

const unit = 10n ** 18n;

// Decimal CULT amounts only. Never round a holder's input through Number.
export function parseAmount(text) {
  if (typeof text !== 'string') throw new Error('Enter a CULT amount.');
  const input = text.trim();
  if (!/^(?:\d+(?:\.\d{0,18})?|\.\d{1,18})$/.test(input) || input.length > 100) {
    throw new Error('Use a decimal amount with up to 18 decimal places.');
  }
  const [whole, fraction = ''] = input.split('.');
  const amount = BigInt(whole || '0') * unit + BigInt(fraction.padEnd(18, '0'));
  if (!amount || amount >= 2n ** 256n) throw new Error('Enter a positive amount within your balance.');
  return amount;
}

// Visibility concerns the account as a whole. Eligibility is per action.
export function hasHoldings(state) {
  return state.balance > 0n || state.dcult > 0n || state.pending > 0n;
}

export function holderChoices(state) {
  if (state.taxable) return [];
  const choices = [];
  if (state.balance > 0n) choices.push('stake');
  if (state.available > 0n) choices.push('unstake');
  if (state.pending > 0n) choices.push('claim');
  return choices;
}

export async function walletState(address, fetchImpl) {
  const { holder } = await readMainnet({ holder: ctx => readHolder(ctx, address) }, fetchImpl);
  return holder;
}

export async function walletSimulation(address, action, amount, fetchImpl) {
  const { result } = await readMainnet({
    result: ctx => simulateHolder(ctx, address, action, amount)
  }, fetchImpl);
  return result;
}
