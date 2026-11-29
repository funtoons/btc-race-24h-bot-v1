// btc-race-24h-bot-v1 — a cbBTC/USDC momentum bot for agent-fun/bars-replay/v1.
//
// Design (from offline backtests on the frozen 1,440-bar dev window):
//   * The dev window is nearly flat overall (+0.15%) with hourly swings up to
//     ~1.5% and tiny 1-minute noise (stdev ~7 bps). Fast EMA crosses whipsaw
//     badly here (-$89 full-size in backtest); slow momentum wins.
//   * Entry: the 30-bar (30-minute) return exceeds +30 bps. That is a real
//     move, not 1-minute noise, and it is big enough to survive the ~26 bps
//     round-trip cost (4 bps fee + 2 bps slippage + price impact each way).
//   * Size: 40% of equity (~$400 of $1,000). Small enough that price impact
//     stays ~7 bps against ~$615k of pool depth, instead of ~16 bps at full
//     size; big enough that a 250 bps winner pays ~$10.
//   * Exit (whichever comes first): take-profit +250 bps vs the fill price,
//     stop-loss -90 bps, a trailing drawdown of 80 bps from the peak since
//     entry, or the 30-bar return turning below -30 bps (momentum gone).
//   * Cooldown: 15 bars after any exit before a new entry, so one whipsaw
//     does not re-enter on the same stale momentum print.
//   * Long only, at most one open position, at most one order per reply.
//   * Fully deterministic: every decision is a pure function of the bars seen
//     so far and the account state. No clock, no environment, no randomness;
//     any randomness would be seeded from hello.seed, but none is needed.
//
// Protocol notes: the harness sends hello once, then one batch per bar
// (each batch carries the bar that just closed plus the fills of the orders
// decided on the previous batch and the current account), then done. The bot
// answers every batch with exactly one reply echoing its seq. An order
// decided on the batch of bar k fills at bar k+1's open, so the entry price
// is only known when the fill comes back in the next batch — the bot tracks
// it from batch.fills, never from the decision-time close.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Trade state, kept outside onBatch so it survives across batches. All of it
// is a deterministic function of the bars and fills seen so far. Declared
// before runBars: onBatch runs while runBars awaits, so these must already
// exist when the first batch arrives.
let closes: number[] = [];
let entryPrice = 0; // USDC, from the buy fill (0 = flat / unknown)
let entryClose = 0; // USDC, close when the buy was decided (fallback only)
let peakSinceEntry = 0; // USDC, highest close since entry
let lastExitSeq = -1000000; // seq of the last sell fill, for the cooldown
let awaitingFill = false; // a buy was sent and its fill has not come back

// Strategy constants (basis points unless noted).
const LOOKBACK_BARS = 30; // momentum window, in bars (1 bar = 1 minute)
const ENTRY_BPS = 30; // 30-bar return must beat this to buy
const EXIT_MOMENTUM_BPS = -30; // 30-bar return below this: momentum gone, sell
const TAKE_PROFIT_BPS = 250; // sell once up this much vs the fill price
const STOP_LOSS_BPS = -90; // sell once down this much vs the fill price
const TRAILING_BPS = 80; // sell once this far below the peak since entry
const COOLDOWN_BARS = 15; // bars to wait after an exit before re-entering
const MIN_HISTORY_BARS = 121; // bars of history before the first entry
const SIZE_BPS_OF_EQUITY = 4000; // buy with 40% of equity
const MAX_SLIPPAGE_BPS = 300; // generous cap: 1-minute moves here are < ~150 bps

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const priceScale = state.symbols.get(SYMBOL)?.price_scale ?? 5;
    const scale = 10 ** priceScale;
    const close = state.close(SYMBOL);
    if (close === null) return [];
    if (state.warmingUp) return [];

    // Fold this batch's fills into the entry tracker. A buy fill fixes the
    // entry price (the price the order actually got at the next bar's open);
    // a sell fill (or an empty position) clears the trade state.
    const pos = state.positions.get(SYMBOL);
    const heldQty = pos?.qty ?? 0n;
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      if (fill.status === 'filled' && fill.side === 'buy') {
        entryPrice = Number(fill.price) / scale;
        peakSinceEntry = entryPrice;
        awaitingFill = false;
      } else if (fill.status === 'filled' && fill.side === 'sell') {
        entryPrice = 0;
        peakSinceEntry = 0;
        awaitingFill = false;
        lastExitSeq = state.seq;
      } else if (fill.status === 'rejected') {
        awaitingFill = false;
      }
    }
    if (heldQty === 0n && entryPrice !== 0) {
      entryPrice = 0;
      peakSinceEntry = 0;
    }

    // History of closes, in USDC, oldest to newest.
    closes.push(Number(close) / scale);
    if (closes.length < MIN_HISTORY_BARS) return [];
    const now = closes[closes.length - 1];
    const back = closes[closes.length - 1 - LOOKBACK_BARS];
    const momBps = ((now - back) / back) * 10000;

    // Holding: check the exits first.
    if (heldQty > 0n) {
      if (entryPrice === 0) {
        // Position held but no fill seen (should not happen): fall back to
        // the close at decision time so exits still work.
        entryPrice = entryClose;
        peakSinceEntry = Math.max(peakSinceEntry, now);
      }
      if (now > peakSinceEntry) peakSinceEntry = now;
      const gainBps = ((now - entryPrice) / entryPrice) * 10000;
      const drawdownBps = ((peakSinceEntry - now) / peakSinceEntry) * 10000;
      const shouldExit =
        gainBps >= TAKE_PROFIT_BPS ||
        gainBps <= STOP_LOSS_BPS ||
        drawdownBps >= TRAILING_BPS ||
        momBps <= EXIT_MOMENTUM_BPS;
      if (shouldExit) {
        return [
          {
            side: 'sell',
            symbol: SYMBOL,
            qty: heldQty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          },
        ];
      }
      return [];
    }

    // Flat: consider an entry.
    if (awaitingFill) return [];
    if (state.seq - lastExitSeq < COOLDOWN_BARS) return [];
    if (momBps <= ENTRY_BPS) return [];
    const notional = (state.equity * BigInt(SIZE_BPS_OF_EQUITY)) / 10000n;
    const spend = notional < state.cash ? notional : state.cash;
    if (spend <= 0n) return [];
    entryClose = now;
    awaitingFill = true;
    return [
      {
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: spend,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      },
    ];
  },
});

// (Trade state lives above runBars.)
