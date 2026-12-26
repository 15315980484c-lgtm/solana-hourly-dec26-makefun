// Pure, deterministic signal logic for the hourly Solana bot.
// All inputs are closes observed up to and including the current bar (no lookahead);
// orders decided here fill at the next bar's open in the replay harness.

export interface Signal {
  symbol: string;
  /** EMA(6)/EMA(18) - 1: short-vs-long trend. */
  trend: number;
  /** Return over the last 12 bars (or since the first bar, early on). */
  momentum: number;
  /** Z-score of the last close vs the last 12 closes. */
  z: number;
  /** RSI over the last 7 changes, 0..100 (50 when flat / not enough data). */
  rsi: number;
  /** Mean absolute hourly return over the last 12 bars. */
  vol: number;
  score: number;
}

export const PARAMS = {
  minBars: 8, // collect this many closes before first trade
  topN: 4,
  // Total exposure by universe regime (median trend across symbols).
  exposureUp: 0.92,
  exposureFlat: 0.55,
  exposureDown: 0.25,
  rankWeights: [0.28, 0.26, 0.24, 0.22],
  maxWeight: 0.24, // under the 25% cap, leaving fee/price headroom
  rebalanceBand: 0.1, // only trade when target vs current differs by >10% of equity
  minTradeFrac: 0.02, // fees-aware: never place a trade under 2% of equity
  buyCooldownBars: 12,
  decisionEveryBars: 6, // full rebalance decisions only every 6 bars (stops hourly)
  stopLoss: -0.08, // vs cost
  trailingArm: 0.06, // peak gain that arms the trailing stop
  trailingGiveback: 0.04, // sell after giving back 4% from the peak price
  takeProfitZ: 2.2,
  takeProfitRsi: 78,
  knifeTrend: -0.015, // below this trend a symbol is not bought, dip or not
};

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

export function signal(symbol: string, closes: number[]): Signal | null {
  const n = closes.length;
  if (n < PARAMS.minBars) return null;
  const last = closes[n - 1];
  if (!(last > 0)) return null;

  const trend = ema(closes, 6) / ema(closes, 18) - 1;
  const look = Math.min(12, n - 1);
  const momentum = last / closes[n - 1 - look] - 1;

  const win = closes.slice(-12);
  const mean = win.reduce((a, x) => a + x, 0) / win.length;
  const sd = Math.sqrt(win.reduce((a, x) => a + (x - mean) * (x - mean), 0) / win.length);
  const z = sd > 0 ? (last - mean) / sd : 0;

  let gain = 0;
  let loss = 0;
  const changes = Math.min(7, n - 1);
  for (let i = n - changes; i < n; i++) {
    const d = closes[i] / closes[i - 1] - 1;
    if (d > 0) gain += d;
    else loss -= d;
  }
  const rsi = gain + loss === 0 ? 50 : (100 * gain) / (gain + loss);

  let volSum = 0;
  const volN = Math.min(12, n - 1);
  for (let i = n - volN; i < n; i++) volSum += Math.abs(closes[i] / closes[i - 1] - 1);
  const vol = volN > 0 ? volSum / volN : 0;

  // Score: trend participation first (so a rally is not missed), momentum second,
  // plus a mean-reversion bonus for a genuine dip (oversold z + RSI) that is not
  // in a collapsing trend, minus a penalty for chasing an extended price.
  let score = 3.0 * trend + 0.3 * momentum;
  if (z < -1.0 && rsi < 40 && trend > -0.012) {
    score += 0.008 * Math.min(2.5, -z) + (rsi < 32 ? 0.006 : 0);
  }
  if (z > 1.2) score -= 0.01 * (z - 1.2);
  // Prefer calmer names at equal signal: hourly memecoin noise is mostly fees.
  score -= 0.15 * vol;

  return { symbol, trend, momentum, z, rsi, vol, score };
}

export function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Target weight (fraction of equity) per symbol; symbols absent from the map target 0. */
export function targetWeights(signals: Signal[]): Map<string, number> {
  const out = new Map<string, number>();
  if (signals.length === 0) return out;
  const regime = median(signals.map((s) => s.trend));
  const exposure =
    regime > 0.002 ? PARAMS.exposureUp : regime > -0.004 ? PARAMS.exposureFlat : PARAMS.exposureDown;

  const ranked = signals
    .filter((s) => s.trend > PARAMS.knifeTrend && s.score > 0.001)
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))
    .slice(0, PARAMS.topN);
  if (ranked.length === 0) return out;

  // In a down regime only genuine dips / resilient names get bought, at the
  // reduced exposure; the rank weights are renormalised over whoever qualifies.
  const weights = PARAMS.rankWeights.slice(0, ranked.length);
  // Water-fill: weight clipped by the per-symbol cap is redistributed to the
  // names still under it, so total exposure is actually deployed.
  const alloc = weights.map(() => 0);
  let remaining = exposure;
  let open = ranked.map((_, i) => i);
  while (remaining > 1e-12 && open.length > 0) {
    const openW = open.reduce((a, i) => a + weights[i], 0);
    const capped = open.filter((i) => alloc[i] + (remaining * weights[i]) / openW >= PARAMS.maxWeight);
    if (capped.length === 0) {
      for (const i of open) alloc[i] += (remaining * weights[i]) / openW;
      remaining = 0;
    } else {
      for (const i of capped) {
        remaining -= PARAMS.maxWeight - alloc[i];
        alloc[i] = PARAMS.maxWeight;
      }
      open = open.filter((i) => !capped.includes(i));
    }
  }
  ranked.forEach((s, i) => out.set(s.symbol, alloc[i]));
  return out;
}
