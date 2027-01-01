// Q128.128 multipliers from the pool's TickMath, one per bit of |tick|.
const factors = [
  0xfffcb933bd6fad37aa2d162d1a594001n, 0xfff97272373d413259a46990580e213an,
  0xfff2e50f5f656932ef12357cf3c7fdccn, 0xffe5caca7e10e4e61c3624eaa0941cd0n,
  0xffcb9843d60f6159c9db58835c926644n, 0xff973b41fa98c081472e6896dfb254c0n,
  0xff2ea16466c96a3843ec78b326b52861n, 0xfe5dee046a99a2a811c461f1969c3053n,
  0xfcbe86c7900a88aedcffc83b479aa3a4n, 0xf987a7253ac413176f2b074cf7815e54n,
  0xf3392b0822b70005940c7a398e4b70f3n, 0xe7159475a2c29b7443b29c7fa6e889d9n,
  0xd097f3bdfd2022b8845ad8f792aa5825n, 0xa9f746462d870fdf8a65dc1f90e061e5n,
  0x70d869a156d2a1b890bb3df62baf32f7n, 0x31be135f97d08fd981231505542fcfa6n,
  0x9aa508b5b7a84e1c677de54f3e99bc9n, 0x5d6af8dedb81196699c329225ee604n,
  0x2216e584f5fa1ea926041bedfe98n, 0x48a170391f7dc42444e8fa2n
];

function sqrtRatio(tick) {
  let ratio = 1n << 128n;
  const bits = Math.abs(tick);
  for (let i = 0; i < factors.length; i++) {
    if (bits & (1 << i)) ratio = (ratio * factors[i]) >> 128n;
  }
  if (tick > 0) ratio = ((1n << 256n) - 1n) / ratio;
  return (ratio + (1n << 32n) - 1n) >> 32n;
}

// Existing NFT principal in raw token units, excluding fees and idle balances.
// Clamp the pool price to the position bounds for fully one-sided positions.
export function positionAmounts(sqrtPrice, tick, { position, liquidity, lower, upper } = {}) {
  if (typeof position !== 'bigint' || position <= 0n ||
      typeof liquidity !== 'bigint' || liquidity <= 0n || liquidity >= 1n << 128n ||
      ![lower, upper, tick].every(t => Number.isInteger(t) && Math.abs(t) <= 887272) ||
      lower >= upper || tick === 887272 || typeof sqrtPrice !== 'bigint' ||
      sqrtPrice < sqrtRatio(tick) || sqrtPrice > sqrtRatio(tick + 1)) return;
  const a = sqrtRatio(lower), b = sqrtRatio(upper);
  const price = sqrtPrice < a ? a : sqrtPrice > b ? b : sqrtPrice;
  return [
    ((liquidity << 96n) * (b - price)) / b / price,
    (liquidity * (price - a)) >> 96n
  ];
}
