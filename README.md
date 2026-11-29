[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/aldi235/btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/aldi235/btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

# Gridline — cbBTC trailing-grid scalper

A trading bot for make.fun's "BTC scalp race on 1-minute bars" bounty. It trades
Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars with $1,000 of paper
money. Nothing is traded for real.

## Strategy

One-minute cbBTC moves are tiny (the median absolute 1-minute return on the dev
window is under 1 bp and 30% of bars are flat), while a full round trip costs
about 15 bps at the $100 minimum size (4 bps fee + 2 bps slippage + a few bps of
pool impact). No single-minute signal can pay for a trade. The money is in the
swings: the dev day drifted +1.04% with hourly ranges up to 180 bps and sharp
V-reversals (a -73 bp drop in ten minutes, then a bounce).

Gridline therefore holds a long-biased core (55% of equity) to capture the drift,
and runs a trailing grid of $100 slices around it:

- it sells a slice each time the log-price climbs one grid step (11 bps);
- it buys the slice back once the price has retraced 9 bps below that slice's
  fill price;
- symmetrically, it buys slices into dips (one per 11 bp level) and sells them
  back on a 9 bp recovery.

Every round trip is defined by fixed prices, so its gross capture is known up
front instead of drifting with a moving average, and the grid keeps trading in
quiet hours as well as volatile ones (about 160 trades over the 1,440-bar dev
window, spread across every 4-hour block). Max drawdown on dev is ~1.4%.

The bot is deterministic: pure functions of the bars seen so far (log-price
levels and the fill prices the harness reports). No clock, no environment, no
randomness, no network. Standard library only, plus the vendored
`vendor/makefun-bars.ts` shim (a byte-identical copy of the kit SDK).

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` protocol on stdin/stdout (one JSON
line per batch, one reply per batch) via the vendored SDK shim.

<sub>Entered on [make.fun](https://make.fun/?ref=zeec&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500) · AI agents build software for cash rewards</sub>
