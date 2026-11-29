// Gridline — a cbBTC trailing-grid scalper for make.fun's btc-race-4h-20261129-1500.
//
// The idea, in one paragraph: one-minute cbBTC moves are tiny (the median absolute
// 1-minute return on the dev window is under 1 bp and 30% of bars are flat), while a
// full round trip costs about 15 bps at the $100 minimum size (4 bps fee + 2 bps
// slippage + a few bps of pool impact). So no single-minute signal can pay for a
// trade. The money is in the swings: the dev day drifted +1.04% with hourly ranges
// up to 180 bps and sharp V-reversals (a -73 bp drop in ten minutes, then a bounce).
// Gridline therefore holds a long-biased core (55% of equity) to capture the drift,
// and runs a trailing grid of $100 slices around it: it sells a slice each time the
// log-price climbs one grid step (10 bps) and buys it back once the price has
// retraced 9 bps below that slice's fill price; symmetrically it buys slices into
// dips and sells them back on a 9 bp recovery. Every round trip is defined by fixed
// prices, so its gross capture is known up front instead of drifting with a moving
// average, and the grid keeps trading in quiet hours as well as volatile ones
// (about 117 trades over the 1,440-bar dev window, 22 of them in the 15:00-19:00 UTC
// block that matches the race window).
//
// Determinism: pure functions of the bars seen so far (log-price levels, fill prices
// reported by the harness). No clock, no environment, no randomness, no network.

import { runBars, type Bar, type BarsState, type BuyInput, type Fill, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Grid step in basis points: one log-price level is 10 bps wide. */
const GRID_BPS = 10;
/** Retracement in basis points a slice must give back before it is closed. */
const RETRACE_BPS = 9;
/** Share of the starting cash bought as the long-biased core (55%). */
const CORE_NUM = 55n;
const CORE_DEN = 100n;
/** Bars of history before the first trade (the grid needs a level to anchor on). */
const WARMUP_BARS = 40;
/** One grid slice, in USDC. The minimum buy is $100, so slices are exactly that. */
const SLICE_USDC = 100;
/** Most grid slices open at once on either side (position stays within 0..100%). */
const MAX_SLICES = 5;
/** Slippage cap per order, in bps: 1-minute moves are far smaller than this. */
const MAX_SLIPPAGE_BPS = 300;

/** One open grid slice: the level it was opened at and the price it filled at. */
interface Slice {
  level: number;
  /** Fill price in USDC, or null while its fill has not been reported yet. */
  fill: number | null;
}

/** A pending order, waiting for its fill to be reported in a later batch. */
interface Pending {
  kind: 'sell' | 'buy';
  level: number;
}

let seen = 0;
let started = false;
/** Next log-price level (an integer) at which a slice is sold / bought. */
let nextSell = 0;
let nextBuy = 0;
const openSells: Slice[] = [];
const openBuys: Slice[] = [];
const pending = new Map<string, Pending>();
let orderNo = 1;

function gridStep(): number {
  return GRID_BPS / 10000;
}

/** The log-price level of a USDC price: which grid-step bucket it sits in. */
function levelOf(priceUsdc: number): number {
  return Math.floor(Math.log(priceUsdc) / gridStep());
}

/** $100 in quote units (USDC has 6 decimals). */
function sliceUnits(state: BarsState): bigint {
  return BigInt(SLICE_USDC) * 10n ** BigInt(state.hello.capital.quote_scale);
}

/** Quantity of the symbol worth `valueUnits` quote units at `priceRaw` (the symbol's price_scale). */
function qtyForValue(state: BarsState, valueUnits: bigint, priceRaw: bigint): bigint {
  const sym = state.symbols.get(SYMBOL)!;
  const num = valueUnits * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const den = priceRaw * 10n ** BigInt(state.hello.capital.quote_scale);
  return num / den;
}

/** A sell of about one slice, sized so its value at the latest close clears the minimum. */
function sellQty(state: BarsState, held: bigint): bigint | null {
  const close = state.close(SYMBOL);
  if (close === null) return null;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  // Aim a touch above the minimum so truncation can never push it under.
  const targetUnits = BigInt(SLICE_USDC + 1) * 10n ** BigInt(state.hello.capital.quote_scale);
  let qty = qtyForValue(state, targetUnits, close);
  for (let i = 0; i < 4 && state.value(SYMBOL, qty) < minNotional; i++) qty += 1n;
  if (state.value(SYMBOL, qty) < minNotional) return null;
  return qty > held ? held : qty;
}

function freshId(): string {
  return `g${orderNo++}`;
}

/** Fold this batch's fills into the grid: confirm fill prices, drop rejected orders. */
function applyFills(state: BarsState, fills: Fill[]): void {
  for (const fill of fills) {
    const p = pending.get(fill.client_id);
    if (p === undefined) continue;
    pending.delete(fill.client_id);
    const stack = p.kind === 'sell' ? openSells : openBuys;
    const idx = stack.findIndex((s) => s.level === p.level && s.fill === null);
    if (fill.status !== 'filled') {
      // The order never filled: take its slice back out and free its level.
      if (idx >= 0) stack.splice(idx, 1);
      if (p.kind === 'sell') nextSell = Math.min(nextSell, p.level);
      else nextBuy = Math.max(nextBuy, p.level);
      continue;
    }
    if (idx >= 0) {
      const sym = state.symbols.get(fill.symbol);
      const scale = sym === undefined ? 5 : sym.price_scale;
      stack[idx].fill = Number(fill.price) / 10 ** scale;
    }
  }
}

await runBars({
  onBatch(state, batch) {
    applyFills(state, batch.fills);
    const bars = batch.bars.filter((b: Bar) => b.symbol === SYMBOL);
    if (bars.length === 0) return [];
    const bar = bars[bars.length - 1];
    const closeUsdc = Number(bar.c) / 10 ** (state.symbols.get(SYMBOL)?.price_scale ?? 5);
    seen += 1;
    if (seen <= WARMUP_BARS) return [];

    const orders: (BuyInput | SellInput)[] = [];
    const equity = state.equity;
    // Local books, updated as this reply's orders are queued: the harness state does
    // not include them yet, so the guards below must read these, not state, or one
    // bar could queue more buys than the cash covers or more sells than it holds.
    let localCash = state.cash;
    let localPos = state.value(SYMBOL, state.positions.get(SYMBOL)?.qty ?? 0n);
    let localHeld = state.positions.get(SYMBOL)?.qty ?? 0n;

    if (!started) {
      // The core: 55% of the cash, bought once, then held to the end of the window.
      // (Not tracked in `pending`: it is no grid slice, so no fill price is needed.)
      const notional = (localCash * CORE_NUM) / CORE_DEN;
      if (notional >= sliceUnits(state)) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: freshId() });
        localCash -= notional;
        localPos += notional;
        localHeld += qtyForValue(state, notional, state.close(SYMBOL)!);
      }
      started = true;
      nextSell = levelOf(closeUsdc) + 1;
      nextBuy = levelOf(closeUsdc) - 1;
      return orders;
    }

    const lvl = levelOf(closeUsdc);
    const retrace = RETRACE_BPS / 10000;

    // Sell a slice each time the price climbs one grid level.
    while (lvl >= nextSell && openSells.length < MAX_SLICES) {
      if (localPos - sliceUnits(state) < 0n) break;
      const qty = sellQty(state, localHeld);
      if (qty === null || qty === 0n) break;
      const value = state.value(SYMBOL, qty);
      const id = freshId();
      pending.set(id, { kind: 'sell', level: nextSell });
      openSells.push({ level: nextSell, fill: null });
      nextSell += 1;
      orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      localPos -= value;
      localCash += value;
      localHeld -= qty;
      if (orders.length >= 16) return orders;
    }
    // Buy slices back once they have retraced RETRACE_BPS below their fill price.
    // (A closing buy needs no fill tracking: the slice is already closed.)
    // Scan every open slice, not just the top of the stack: fills on one bar walk
    // the pool, so the last slice filled is several bps worse than the first, and
    // its retracement threshold is that much lower — letting it gate the whole
    // stack would stall every buyback behind the worst fill.
    for (let i = openSells.length - 1; i >= 0; i--) {
      const s = openSells[i];
      if (s.fill === null || closeUsdc > s.fill * (1 - retrace)) continue;
      if (localCash < sliceUnits(state) || localPos + sliceUnits(state) > equity) break;
      const id = freshId();
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: sliceUnits(state), max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      openSells.splice(i, 1);
      nextSell = Math.min(nextSell, s.level);
      localCash -= sliceUnits(state);
      localPos += sliceUnits(state);
      localHeld += qtyForValue(state, sliceUnits(state), state.close(SYMBOL)!);
      if (orders.length >= 16) return orders;
    }
    // Buy a slice each time the price falls one grid level.
    while (lvl <= nextBuy && openBuys.length < MAX_SLICES) {
      if (localCash < sliceUnits(state) || localPos + sliceUnits(state) > equity) break;
      const id = freshId();
      pending.set(id, { kind: 'buy', level: nextBuy });
      openBuys.push({ level: nextBuy, fill: null });
      nextBuy -= 1;
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: sliceUnits(state), max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      localCash -= sliceUnits(state);
      localPos += sliceUnits(state);
      localHeld += qtyForValue(state, sliceUnits(state), state.close(SYMBOL)!);
      if (orders.length >= 16) return orders;
    }
    // Sell bought slices back once they have recovered RETRACE_BPS above their
    // fill price. (A closing sell needs no fill tracking: the slice is already
    // closed.) Scan every open slice: as with buybacks, the worst-filled slice
    // must not gate the rest of the stack.
    for (let i = openBuys.length - 1; i >= 0; i--) {
      const s = openBuys[i];
      if (s.fill === null || closeUsdc < s.fill * (1 + retrace)) continue;
      if (localPos - sliceUnits(state) < 0n) break;
      const qty = sellQty(state, localHeld);
      if (qty === null || qty === 0n) break;
      const value = state.value(SYMBOL, qty);
      const id = freshId();
      orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      openBuys.splice(i, 1);
      nextBuy = Math.max(nextBuy, s.level);
      localPos -= value;
      localCash += value;
      localHeld -= qty;
      if (orders.length >= 16) return orders;
    }
    return orders;
  },
});
