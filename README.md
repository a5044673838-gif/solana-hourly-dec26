# solana-hourly-dec26

[![make.fun · u-anhtan7d123-hourly-solana-trading-bb48c7e2](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/a5044673838-gif/solana-hourly-dec26/rank.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/a5044673838-gif/solana-hourly-dec26/reward.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-bb48c7e2)

Deterministic hourly trading bot for the make.fun Solana bars replay
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), scored on net PnL over the
final 72-hour window against the buy-and-hold baseline. Offline paper replay
only: no network, no clock, no randomness, long only, no leverage.

## Strategy

- **Donchian breakout entries.** Each symbol is scored on a close through its
  prior Donchian channel high (lookback adapts to available history, up to
  24h), confirmed by EMA trend (12 vs 26) and 6h/18h momentum. A volatility
  compression bonus rewards breakouts that emerge from an ATR squeeze
  (6h ATR well below its 24h baseline); breakouts out of expanding chop are
  penalised. A name below its fast EMA cannot score as a buy.
- **Breadth-driven cash regime.** Gross exposure follows the share of the
  universe in an uptrend: broad strength means nearly fully invested in the
  top three breakouts (score-weighted, capped at 23.5% per symbol under the
  25% limit); weak breadth parks most capital in cash instead of riding a
  falling market the way buy-and-hold does.
- **Hourly risk exits.** Between rebalances, every bar checks an ATR trailing
  stop off the peak close since entry, a hard drawdown stop from that peak,
  and a Donchian breakdown through prior lows. Stopped-out names sit out a
  cooldown before they can be bought again.
- **Low churn.** Scheduled rebalances run every 12 bars with a 4.5%-of-equity
  no-trade band, so the 10bps fee and slippage are not paid for noise. Sell
  proceeds never fund same-reply buys, so a top-up pass runs on the bar after
  a selling rebalance. Buys are sized against cash on hand, the weight cap,
  and the modelled pool impact.
- **Short-history staging.** Before a channel can form, the bot stages into a
  liquid-major placeholder basket (SOL, WETH, JITOSOL, RAY) at partial gross
  exposure, then rotates into ranked breakouts as history builds. Missing
  bars for a symbol simply leave its last signal in place.

Competition: https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2

## Run it

```
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout
via the vendored kit SDK in `vendor/makefun-bars.ts`. Two runs on the same
input produce byte-identical replies.
