# BTC Scalp Bot — btc-race-4h-20261129-1500

[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/imusic-487/btc-race-4h-20261129/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/imusic-487/btc-race-4h-20261129/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![competition](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)

Entry for [BTC scalp race on 1-minute bars](https://make.fun/bounty/btc-race-4h-20261129-1500)
($100, top 50 paid). Long-only cbBTC bot on 1-minute bars, $1,000 paper money,
one-bar fill latency. `main.ts` speaks `agent-fun/bars-replay/v1` through the kit
SDK shim in `vendor/` (byte-identical copy, not counted as authored code).

## Why two sleeves

The race window is only 240 bars and the guardrail needs **at least 20 trades**
there, while a round trip costs ~15–26 bps. Pure dip-recovery earns money in this
dev window but trades far too rarely (a few dozen trades per 1,440 bars); pure
high-frequency scalping trades enough but loses to fees in every scan. So the bot
pairs the two:

- **Core grid** — up to ten $110 tranches. Buy one when the close falls 5 bps
  below the last core trade's close; sell the oldest tranche when the close rises
  5 bps above its own fill price, at most one sale a bar, so a rally peels
  tranches off one bar at a time. A 2% break under the window's first close
  flattens everything.
- **Churn scalp** — one $110 tranche at a time. Buy 6 bps under the highest close
  of the previous 5 bars; sell at +30 bps, −20 bps, or after 40 bars. On its own
  it roughly breaks even after fees; paired with the core it buys the trade count
  the guardrail needs while the core's dip-riding pays for it.

Every order is a fixed $110 tranche: big enough that a sell stays above the $100
minimum notional even after the sleeve's 20 bps stop-out, small enough that pool
impact stays near 2 bps a leg. All decisions are integer (`bigint`) comparisons
on closes, so two runs on the same bars give byte-identical replies: no clock,
no environment, no randomness.

## Local grade (dev window, 1,440 bars)

`node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process`,
final version (after two in-session revisions):

- **Net PnL +$8.787477** (return +0.88%), fees $6.60, net PnL at 2x fees +$2.17
- **146 trades**, win rate 0.44, max drawdown 1.72%, exposure 0.54, 0 rejected
- Guardrails met; L1 regrade reproduced byte for byte (deterministic)
- Per 240-bar block, trades were 20 / 14 / 20 / 24 / 31 / 37 in the backtester
  (5 of 6 blocks clear 20), so a typical race window should clear the bar;
  the quietest block (14) is the known risk
- Delay robustness: deciding 5 bars late still nets +$2.30 in the backtester

Earlier revisions graded +$8.03 / 122 trades (before the core-reference fix) and
+$10.28 / 122 trades (before the churn time-stop fix); the final version trades
the small PnL edge for the trade count the guardrail demands.
