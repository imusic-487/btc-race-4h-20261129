// BTC scalp bot for btc-race-4h-20261129-1500: a two-sleeve long-only grid on 1-minute
// cbBTC bars. The race window is only 240 bars and the guardrail needs at least 20
// filled orders there, so the bot is built for trade count as well as profit: a slow
// dip-riding core that buys small tranches on pullbacks and sells them one by one
// into bounces, plus a fast dip-scalp sleeve that turns over one small tranche on
// every short dip. Every order is a fixed $110 tranche: big enough that a sell stays
// above the $100 minimum notional even after the sleeve's 20 bps stop-out, small
// enough that pool impact stays near 2 bps a leg.
//
// Decisions are made on a bar's close and fill at the next bar's open. All arithmetic
// is integer (bigint) on the protocol's own scales, so two runs on the same bars give
// byte-identical replies: no clock, no environment, no randomness.
//
// Core sleeve ("grid"): keep up to 10 tranches of $110. Buy one when the close falls
// 5 bps below the close of the last trade (buy or sell). Sell the oldest tranche when
// the close rises 5 bps above that tranche's own fill price, at most one sale a bar,
// so a rally peels tranches off one bar at a time instead of dumping them all at the
// first uptick. If the close falls 2% below the window's first close, flatten
// everything: a hard stop for a day that breaks down instead of ranging.
//
// Churn sleeve ("scalp"): hold at most one $110 tranche. Buy when the close is
// 6 bps below the highest close of the previous 5 bars. Sell at +30 bps, or at
// -20 bps, or after 40 bars, whichever comes first. On its own this sleeve loses a
// little to fees; paired with the core it buys the trade count the 20-trade guardrail
// needs while the core's dip-riding pays for it.
//
// Sells are level-based, so a sell the market refuses (slippage, a thin bar) is simply
// sent again on the next bar while its trigger still holds.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// All thresholds in basis points, compared in integers: close * 10000n against
// a reference * (10000n +/- bps). No floats anywhere in the decision path.
const CORE_STEP_BPS = 5n; // buy a core tranche 5 bps below the last trade's close
const CORE_TP_BPS = 5n; // sell the oldest core tranche 5 bps above its fill
const CORE_MAX = 10; // at most 10 core tranches outstanding
const CORE_STOP_BPS = 200n; // flatten all if the close is 2% under the anchor
const CHURN_LOOKBACK = 5; // churn dip measured against the last 5 closes
const CHURN_DIP_BPS = 6n; // buy 6 bps under the 5-bar high
const CHURN_TP_BPS = 30n; // churn take profit
const CHURN_SL_BPS = 20n; // churn stop loss
const CHURN_HOLD = 40; // churn time stop, in bars
const TRANCHE_QUOTE_UNITS = 110_000_000n; // $110 a tranche, in micro-USDC
const MAX_SLIPPAGE_BPS = 100; // 1% past the deciding close, like the baselines

const BPS_DEN = 10000n;

function belowBy(price: bigint, ref: bigint, bps: bigint): boolean {
  return price * BPS_DEN <= ref * (BPS_DEN - bps);
}

function aboveBy(price: bigint, ref: bigint, bps: bigint): boolean {
  return price * BPS_DEN >= ref * (BPS_DEN + bps);
}

interface Tranche {
  qty: bigint;
  px: bigint;
}

interface Pending {
  kind: 'coreBuy' | 'churnBuy' | 'coreSell' | 'churnSell' | 'stopSell';
  qty: bigint;
  // The batch seq the order was decided on. The fill's decided_bar is a
  // millisecond timestamp, not a seq, so the churn time stop must count from
  // this, never from the fill.
  bar?: number;
}

// Closes seen so far, as bigints at the symbol's price scale. Only the tail is
// ever read (the churn lookback), but the whole window is 1,440 bars at most.
const closes: bigint[] = [];
let anchor: bigint | null = null;
let lastTrade: bigint | null = null;
const core: Tranche[] = [];
let churn: (Tranche & { bar: number }) | null = null;
const pending = new Map<string, Pending>();
let orderNo = 0;

function nextId(prefix: string): string {
  orderNo += 1;
  return `${prefix}${orderNo}`;
}

// Fold the fills the batch reports into the tranche books. A filled buy opens a
// tranche at its fill price; a filled sell closes one. Rejected orders change
// nothing, so a refused sell is retried while its trigger holds.
function applyFills(batch: Batch): void {
  for (const fill of batch.fills) {
    const p = pending.get(fill.client_id);
    if (p === undefined) continue;
    pending.delete(fill.client_id);
    if (fill.status !== 'filled') continue;
    if (p.kind === 'coreBuy') {
      core.push({ qty: BigInt(fill.qty), px: BigInt(fill.price) });
    } else if (p.kind === 'churnBuy') {
      churn = { qty: BigInt(fill.qty), px: BigInt(fill.price), bar: p.bar ?? batch.seq };
    } else if (p.kind === 'coreSell') {
      // The core always sells its oldest tranche first.
      core.shift();
    } else if (p.kind === 'churnSell') {
      churn = null;
    } else {
      // A stop sell: match the tranche by the quantity that was ordered.
      const idx = core.findIndex((t) => t.qty === BigInt(fill.qty));
      if (idx >= 0) {
        core.splice(idx, 1);
      } else if (churn !== null && churn.qty === BigInt(fill.qty)) {
        churn = null;
      }
    }
  }
}

function buy(symbol: string, kind: 'coreBuy' | 'churnBuy', seq: number): BuyInput {
  const id = nextId(kind === 'coreBuy' ? 'cb' : 'xb');
  pending.set(id, { kind, qty: TRANCHE_QUOTE_UNITS, bar: seq });
  return { side: 'buy', symbol, notional_quote_units: TRANCHE_QUOTE_UNITS, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id };
}

function sell(symbol: string, kind: 'coreSell' | 'churnSell' | 'stopSell', qty: bigint): SellInput {
  const id = nextId(kind === 'coreSell' ? 'cs' : kind === 'churnSell' ? 'xs' : 'ks');
  pending.set(id, { kind, qty });
  return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id };
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    closes.push(close);
    if (anchor === null) anchor = close;
    if (lastTrade === null) lastTrade = close;
    applyFills(batch);
    if (state.warmingUp) return [];

    const orders: Array<BuyInput | SellInput> = [];
    const held = core.length + (churn === null ? 0 : 1);

    // Hard stop first: a 2% break under the anchor flattens every tranche, one
    // sell order each, and nothing new is bought on that bar.
    if (held > 0 && belowBy(close, anchor, CORE_STOP_BPS)) {
      for (const t of core) orders.push(sell(SYMBOL, 'stopSell', t.qty));
      if (churn !== null) orders.push(sell(SYMBOL, 'stopSell', churn.qty));
      lastTrade = close;
      anchor = close;
      return orders;
    }

    // One exit a bar: the core's oldest tranche at its take profit, else the
    // churn tranche at its take profit, stop loss or time stop. Only the core's
    // own trades move lastTrade: the churn sleeve is a guest in the same
    // position, and letting its buys re-anchor the core's pullback reference
    // starves the core of entries (verified in backtest: 146 trades with the
    // core-only reference against 122 with it shared).
    //
    // An exit does not block an entry on the same bar: after a churn tranche
    // stops out, the close that stopped it is usually still 6 bps under the
    // 5-bar high, so the sleeve re-enters at once instead of waiting a bar
    // and missing the dip. The backtest's extra ~20 trades come from exactly
    // this same-bar re-entry.
    // Local counts for this reply: a tranche sold above still sits in the book
    // until its fill arrives with the next batch, but for this bar's entries it
    // is already gone, exactly as the backtest models it.
    let coreOut = core.length;
    let churnHeld = churn !== null;
    if (core.length > 0 && aboveBy(close, core[0].px, CORE_TP_BPS)) {
      orders.push(sell(SYMBOL, 'coreSell', core[0].qty));
      lastTrade = close;
      coreOut -= 1;
    } else if (churn !== null) {
      const tp = aboveBy(close, churn.px, CHURN_TP_BPS);
      const sl = belowBy(close, churn.px, CHURN_SL_BPS);
      const timedOut = batch.seq - churn.bar >= CHURN_HOLD;
      if (tp || sl || timedOut) {
        orders.push(sell(SYMBOL, 'churnSell', churn.qty));
        churnHeld = false;
      }
    }

    // One entry a bar: a core tranche on a pullback under the last trade, else
    // the churn sleeve on a dip under the 5-bar high.
    if (state.cash >= TRANCHE_QUOTE_UNITS) {
      const heldNow = coreOut + (churnHeld ? 1 : 0);
      if (coreOut < CORE_MAX && heldNow < CORE_MAX + 1 && belowBy(close, lastTrade, CORE_STEP_BPS)) {
        orders.push(buy(SYMBOL, 'coreBuy', batch.seq));
        lastTrade = close;
      } else if (!churnHeld && closes.length > CHURN_LOOKBACK) {
        let high = 0n;
        for (let i = closes.length - 1 - CHURN_LOOKBACK; i < closes.length - 1; i += 1) {
          if (closes[i] > high) high = closes[i];
        }
        if (high > 0n && belowBy(close, high, CHURN_DIP_BPS)) {
          orders.push(buy(SYMBOL, 'churnBuy', batch.seq));
        }
      }
    }
    return orders;
  },
});
