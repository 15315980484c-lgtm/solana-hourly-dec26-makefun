// Hourly Solana paper-trading bot (agent-fun/bars-replay/v1).
//
// Approach: regime-scaled trend participation + mean-reversion dip buying.
// Each bar, every symbol is scored on EMA(6/18) trend, 12h momentum, an
// oversold-dip bonus (z-score + RSI, only when the trend is not collapsing),
// an extension penalty, and a volatility penalty. The top 4 names get rank
// weights of a total exposure set by the universe's median trend (92% up /
// 55% flat / 25% down), so the bot stays invested in a rally (where cash
// loses to buy-and-hold) but de-risks into a broad decline (where full
// exposure loses to it). Rebalancing only happens outside a 10%-of-equity
// band, full decisions only every 6 bars, with a per-symbol buy cooldown
// and a minimum trade size, so the 10bps fee + 5bps slippage + pool impact
// is not churned away. Positions exit on a -8% stop vs cost, a 4% trailing
// giveback once up 6%, or an overbought take-profit (z > 2.2, RSI > 78). Deterministic, long only,
// no lookahead: decisions use closes up to the current bar and fill at the
// next open.

import { runBars, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';
import { PARAMS, signal, targetWeights, type Signal } from './strategy.ts';

const BUY_SLIPPAGE_BPS = 200;
const SELL_SLIPPAGE_BPS = 300;

const closes = new Map<string, number[]>();
const peakPrice = new Map<string, number>(); // highest close since position opened
const lastBuySeq = new Map<string, number>();
let seq = -1;

await runBars({
  onBatch(state, batch) {
    seq = batch.seq;
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      fresh.add(bar.symbol);
      const arr = closes.get(bar.symbol) ?? [];
      arr.push(Number(bar.c));
      if (arr.length > 96) arr.shift();
      closes.set(bar.symbol, arr);
      if (state.positions.has(bar.symbol)) {
        const c = Number(bar.c);
        peakPrice.set(bar.symbol, Math.max(peakPrice.get(bar.symbol) ?? c, c));
      }
    }
    if (state.warmingUp) return [];

    const equity = state.equity;
    if (equity <= 0n) return [];
    const equityF = Number(equity);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const minTrade = BigInt(Math.floor(equityF * PARAMS.minTradeFrac));
    const floor = minTrade > minNotional ? minTrade : minNotional;

    const signals: Signal[] = [];
    const bySymbol = new Map<string, Signal>();
    for (const { symbol } of state.hello.symbols) {
      const s = signal(symbol, closes.get(symbol) ?? []);
      if (s) {
        signals.push(s);
        bySymbol.set(symbol, s);
      }
    }
    if (signals.length === 0) return [];
    const targets = targetWeights(signals);
    // Full decisions every 6 bars; between them only the hard stop is checked.
    // Hourly rebalancing churned ~2 trades/bar in v1 and fees ate the edge.
    const decisionBar = seq >= PARAMS.minBars && (seq - PARAMS.minBars) % PARAMS.decisionEveryBars === 0;

    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    let cashLeft = state.cash;
    const selling = new Set<string>();

    // --- Exits first: stops, trailing, take-profit, dropped-from-targets. ---
    for (const [symbol, held] of state.positions) {
      if (!fresh.has(symbol)) continue;
      const value = state.value(symbol, held.qty);
      const valueFrac = Number(value) / equityF;
      const s = bySymbol.get(symbol);
      const last = (closes.get(symbol) ?? []).at(-1) ?? 0;
      const peak = peakPrice.get(symbol) ?? last;
      const pnl = held.cost > 0n ? Number(value) / Number(held.cost) - 1 : 0;

      const stopHit = pnl <= PARAMS.stopLoss;
      const trailingHit =
        peak > 0 && last <= peak * (1 - PARAMS.trailingGiveback) && pnl > 0 &&
        // armed only if the peak itself was a real gain over average cost
        Number(value) * (peak / Math.max(last, 1)) >= Number(held.cost) * (1 + PARAMS.trailingArm);
      const takeProfit = s !== undefined && s.z > PARAMS.takeProfitZ && s.rsi > PARAMS.takeProfitRsi;
      const target = targets.get(symbol) ?? 0;
      // Exit a name only when its trend has actually broken, not merely
      // because it slipped out of the top 4 this bar (that was v1's churn).
      const dropped =
        target === 0 && (s === undefined || s.trend <= PARAMS.knifeTrend || s.score <= -0.015);

      if (stopHit || (decisionBar && (trailingHit || takeProfit || dropped))) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        selling.add(symbol);
        peakPrice.delete(symbol);
        continue;
      }
      void valueFrac;
    }

    // --- Entries / top-ups toward target weights, best score first. ---
    const rankedTargets = (decisionBar ? [...targets.entries()] : []).sort(
      (a, b) => (bySymbol.get(b[0])?.score ?? 0) - (bySymbol.get(a[0])?.score ?? 0),
    );
    for (const [symbol, target] of rankedTargets) {
      if (!fresh.has(symbol) || selling.has(symbol)) continue;
      const held = state.positions.get(symbol);
      const currentFrac = held ? Number(state.value(symbol, held.qty)) / equityF : 0;
      const gap = target - currentFrac;
      if (gap <= (held ? PARAMS.rebalanceBand : 0.02)) continue;
      const lastBuy = lastBuySeq.get(symbol);
      if (held && lastBuy !== undefined && seq - lastBuy < PARAMS.buyCooldownBars) continue;

      let spend = BigInt(Math.floor(equityF * gap));
      const room = state.weightRoom(symbol);
      if (spend > room) spend = room;
      if (spend > cashLeft) spend = cashLeft;
      if (spend < floor) continue;
      // Fees-aware: skip if estimated pool impact alone eats the edge.
      const impact = state.impactBps(symbol, spend);
      if (impact !== null && impact > 50n) continue;
      buys.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: BUY_SLIPPAGE_BPS });
      cashLeft -= spend;
      lastBuySeq.set(symbol, seq);
      const last = (closes.get(symbol) ?? []).at(-1);
      if (last !== undefined && !held) peakPrice.set(symbol, last);
    }

    const orders: OrderInput[] = [...sells, ...buys];
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
