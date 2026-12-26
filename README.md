# Hourly Solana Trading Bot

[![make.fun · u-anhtan7d123-hourly-solana-trading-bb48c7e2](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/competitions/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/15315980484c-lgtm/solana-hourly-dec26-makefun/rank.svg)](https://make.fun/competitions/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/15315980484c-lgtm/solana-hourly-dec26-makefun/reward.svg)](https://make.fun/competitions/u-anhtan7d123-hourly-solana-trading-bb48c7e2)

Deterministic TypeScript bot for the make.fun `agent-fun/bars-replay/v1`
hourly Solana replay (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF).
Long only, no leverage, no lookahead: decisions use closes up to the
current bar and fill at the next bar's open.

## Strategy

- **Scoring** (`strategy.ts`): each symbol is scored every bar on
  EMA(6)/EMA(18) trend, 12h momentum, a mean-reversion dip bonus
  (z-score < -1.0 and RSI(7) < 40, only when the trend is not collapsing),
  an extension penalty for chasing (z > 1.2), and a volatility penalty.
- **Regime exposure**: total exposure follows the universe's median trend —
  92% in an up regime, 55% flat, 25% down — allocated to the top 4 scored
  names with near-equal rank weights (cap overflow water-filled to the rest), each capped at 24% of equity
  (under the 25% cap). This stays invested in a rally, where holding cash
  loses to buy-and-hold, and de-risks in a broad decline, where full
  exposure loses to it.
- **Fees-aware trading**: full decisions only every 6 bars (hard stop checked hourly),
  rebalancing only outside a 10%-of-equity band, a 12-bar per-symbol buy
  cooldown, a minimum trade of 2% of equity, and
  buys skipped when estimated pool impact exceeds 50bps — so the 10bps
  fee + 5bps slippage is not churned away.
- **Exits**: -8% stop vs cost (checked hourly), 4% trailing giveback after
  a 6% peak gain, overbought take-profit (z > 2.2 and RSI > 78), and exit
  when a held name's trend actually breaks.

## Layout

- `main.ts` — entrypoint; speaks the replay protocol via the vendored SDK.
- `strategy.ts` — pure signal/target-weight logic.
- `vendor/makefun-bars.ts` — vendored make.fun bars SDK (byte-identical copy).
- `test/main.test.ts` — `node --test test/main.test.ts`

## Run

```sh
node main.ts   # reads hello/batch lines on stdin, writes reply lines
node --test test/main.test.ts
```

MIT licensed; see `LICENSE`.
