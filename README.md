# btc-race-24h-bot-v1

[![make.fun](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/funtoons/btc-race-24h-bot-v1/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/funtoons/btc-race-24h-bot-v1/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)

A cbBTC/USDC trading bot for the make.fun bounty
[Race a BTC trading bot live for 24 hours](https://make.fun/bounty/btc-race-24h-20261130-0200).
It speaks `agent-fun/bars-replay/v1`: one `hello`, one `batch` per 1-minute
bar, one `reply` with its `orders` per batch.

## Strategy

Momentum over 30-minute bars, sized for the fee/impact reality of this pool:

- **Entry:** the 30-bar return exceeds +30 bps. The dev window is nearly flat
  (+0.15% over 24 h) with ~7 bps of 1-minute noise, so fast signals whipsaw;
  a 30-minute move is a real move and clears the ~26 bps round-trip cost
  (4 bps fee + 2 bps slippage + price impact each way).
- **Size:** 40% of equity (~$400). Against ~$615k of pool depth that costs
  ~7 bps of impact instead of ~16 bps at full size.
- **Exit (first trigger wins):** take-profit +250 bps vs the fill price,
  stop-loss −90 bps, trailing drawdown 80 bps from the peak since entry, or
  the 30-bar return falling below −30 bps (momentum gone).
- **Cooldown:** 15 bars after any exit before a new entry, to avoid
  re-entering on the same stale momentum print.
- Long only, one open position, at most one order per reply.

Backtested offline on the frozen 1,440-bar dev window (fills modelled with
the 4 bps fee, 2 bps slippage and constant-product impact against each bar's
open depth): **net PnL ≈ +$4.81, 12 trades, max drawdown ≈ 0.46%**.
Parameter neighbours (TP 200–300, SL 80–100, trail 70–100) all stay between
+$4.81 and +$6.13, so the result is not a knife-edge fit; the first half
loses ~$1 and the second half makes ~$6.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim,
  copied byte-identical from the kit's `sdk/makefun-bars.ts`.
- `LICENSE` — MIT.

## Determinism

Every decision is a pure function of the bars and fills seen so far. No wall
clock, no environment, no network, no randomness. Two runs on the same data
produce byte-identical action logs (verified locally, twice).

## Grade locally

From the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/btc-race-24h-bot-v1 --driver docker
```
