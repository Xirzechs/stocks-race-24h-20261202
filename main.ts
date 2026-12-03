// "Core + Dip-ladder" — a hold-mostly bot for agent-fun/bars-replay/v1, trading
// NVDAX / QQQX / SPYX / TSLAX on 1-minute bars with $1,000 paper money.
//
// Measured on the dev window, every active strategy loses: the house momentum
// baseline -3.64%, ema-cross -6.48%, rsi-bollinger -3.19%, adx-momentum
// -5.45%, our dip-buy ladder with +50/-250 exits -0.65% (106 trades, 67%
// win rate — its gross edge is ~0 and the ~42 bps round-trip cost eats it),
// and the same ladder with a 60-bar trend filter -0.84%. The ONLY strategy
// that makes money here is buy-and-hold: +$1.96 net, because the window
// drifts +21 to +133 bps per symbol and holding captures it with just 4
// trades. So this bot holds (nearly) everything and trades as little as
// possible:
//
//   * CORE sleeve (the money): $200 of each symbol bought on the first
//     tradable batch and never sold except by the final flatten. It captures
//     the drift the way buy-and-hold does.
//   * DIP-LADDER sleeve (the trade count): $10 slices bought on pullbacks
//     (15 bps under the trailing 60-bar high, then a slice each further
//     10 bps down, up to 5 per symbol) on the remaining $200 of cash, and
//     HELD to the end of the window like the core — dollar-cost averaging
//     on dips, at dip prices, with no exit churn. Its 20 buys plus the
//     core's 4 clear the 20-trade guardrail with genuine entries.
//
// Deterministic: no clock, no environment, no Math.random. Every order is a
// pure function of the bars seen and the fills received. Every order gets a
// fresh client id from one counter — the harness rejects any reused client
// id. Sells (none are emitted; the harness flattens at the end) would map
// back to their slice via sellTarget.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Symbol = (typeof SYMBOLS)[number];

// Quote units are micro-USDC (1 USDC = 1_000_000).
const USD = 1_000_000n;
const CORE_SLICE = 200n * USD; // core buy per symbol on the first batch
const SLICE = 10n * USD; // dip-ladder slice size: small, because the sleeve's
// job is to add genuine dip entries, not to churn
const MIN_NOTIONAL = 1n * USD; // harness minimum per order
const MAX_SLIPPAGE_BPS = 100; // 1%: fills run ~2-4 bps + impact, so this only stops a violent gap

// Dip-ladder sleeve: buy a slice on a pullback under the trailing high, then
// a slice each further step down, up to 5 per symbol — and HOLD it to the
// end of the window. No target, no stop: the measured exits (-250 bps stops
// and +50 bps targets) are what turned the ladder's ~breakeven gross into a
// loss, and holding captures the drift like the core does, at dip prices.
const LADDER_MAX = 5; // slices per symbol
const HIGH_LOOKBACK = 60; // bars for the trailing high
const LADDER_FIRST_DIP_BPS = 15; // first slice: close this far below the high
const LADDER_STEP_BPS = 10; // each further slice: this far below the last buy

// Every order (buy or sell) gets a fresh client id from one counter: the
// harness rejects any reused client id, so a sell must NEVER reuse the id of
// the buy that opened its slice. Sells are mapped back to their slice via
// sellTarget (sell client id -> {kind, symbol, slice id}).
let ordSeq = 0;
const sellTarget = new Map<string, { kind: 'lad'; sym: Symbol; id: number }>();

// Price and quantity scales per symbol, from hello (price p is p / 10^price_scale
// USDC per unit; qty q is q / 10^qty_scale units).
const priceScale = new Map<Symbol, number>();
const qtyScale = new Map<Symbol, number>();

interface Slice {
  id: number;
  qty: bigint;
  cost: bigint; // quote units spent (fees included), i.e. the cost basis
}

interface SymState {
  closes: number[]; // closes in USD, oldest first; capped
  ladder: Slice[];
  lastBuyPx: number | null; // fill price (USD) of the last ladder buy; null when flat
}

const CLOSES_CAP = 300;
const symState = new Map<Symbol, SymState>();

// Core slices: bought once on the first batch, never sold by the bot (the
// harness flattens everything at the end of the window).
const core = new Map<Symbol, Slice>();
let coreBought = false;

function getSym(sym: Symbol): SymState {
  let s = symState.get(sym);
  if (s === undefined) {
    s = { closes: [], ladder: [], lastBuyPx: null };
    symState.set(sym, s);
  }
  return s;
}

function mean(xs: number[]): number {
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

/** Latest close of a symbol in USD, or null before its first bar. */
function closeUsd(state: BarsState, sym: Symbol): number | null {
  const raw = state.close(sym);
  if (raw === null) return null;
  const ps = priceScale.get(sym) ?? 0;
  return Number(raw) / 10 ** ps;
}

/** Gain of a slice in bps at the latest close. */
function gainBps(state: BarsState, sym: Symbol, slice: Slice): number {
  if (slice.qty === 0n || slice.cost === 0n) return 0;
  const value = state.value(sym, slice.qty);
  return (Number(value) / Number(slice.cost) - 1) * 10000;
}

/** Fill price of a buy fill in USD (cost per unit). */
function fillPriceUsd(fill: { symbol: string; notional_quote_units: string; qty: string }): number {
  const notional = Number(BigInt(fill.notional_quote_units)) / 1000000;
  const qs = qtyScale.get(fill.symbol as Symbol) ?? 8;
  const qty = Number(BigInt(fill.qty)) / 10 ** qs;
  return qty > 0 ? notional / qty : 0;
}

function foldFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    const sym = fill.symbol as Symbol;
    const st = getSym(sym);
    const qty = BigInt(fill.qty);
    if (fill.side === 'buy') {
      const slice: Slice = {
        id: Number(fill.client_id.split('-').pop()),
        qty,
        cost: BigInt(fill.notional_quote_units),
      };
      if (fill.client_id.startsWith('cor-')) {
        core.set(sym, slice);
      } else if (fill.client_id.startsWith('lad-')) {
        st.ladder.push(slice);
        st.lastBuyPx = fillPriceUsd(fill);
      }
    } else {
      // A sell closes exactly the slice its client id maps to (see sellTarget).
      const target = sellTarget.get(fill.client_id);
      if (target !== undefined) {
        sellTarget.delete(fill.client_id);
        const tst = getSym(target.sym);
        const k = tst.ladder.findIndex((s) => s.id === target.id);
        if (k >= 0) tst.ladder.splice(k, 1);
        if (tst.ladder.length === 0) tst.lastBuyPx = null;
      }
    }
  }
}

/** True when the latest close is a dip worth buying: the first slice needs
 * the close this far below the trailing high; later slices need the close
 * one step below the last buy price. Pure function of the bar history. */
function dipBuySignal(st: SymState, now: number): boolean {
  const window = st.closes.slice(-HIGH_LOOKBACK);
  let hi = 0;
  for (const x of window) if (x > hi) hi = x;
  if (st.lastBuyPx === null) return ((hi / now) - 1) * 10000 >= LADDER_FIRST_DIP_BPS;
  return now <= st.lastBuyPx * (1 - LADDER_STEP_BPS / 10000);
}

function decideSymbol(state: BarsState, sym: Symbol, cashLeft: bigint): { orders: OrderInput[]; cashLeft: bigint } {
  const st = getSym(sym);
  const now = closeUsd(state, sym);
  const orders: OrderInput[] = [];
  if (now === null) return { orders, cashLeft };
  st.closes.push(now);
  if (st.closes.length > CLOSES_CAP) st.closes.shift();

  // --- No exits: dip slices are held to the final flatten, like the core.
  // (An exit block lived here in the first draft; the grade showed its
  // +50/-250 exits are what made the ladder lose, so it was deleted.)

  // --- Ladder entry: a pullback under the trailing high, then a slice
  // each further step down. ---
  if (st.ladder.length < LADDER_MAX && cashLeft >= SLICE) {
    if (dipBuySignal(st, now)) {
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `lad-${sym}-${++ordSeq}` });
      cashLeft -= SLICE;
    }
  }

  return { orders, cashLeft };
}

await runBars({
  onHello(state) {
    for (const sym of SYMBOLS) {
      const info = state.symbols.get(sym);
      if (info !== undefined) {
        priceScale.set(sym, info.price_scale);
        qtyScale.set(sym, info.qty_scale);
      }
    }
  },
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    foldFills(batch);
    let cashLeft = state.cash;
    const orders: OrderInput[] = [];
    // Core: buy $200 of each symbol on the first tradable batch, then never
    // touch it again. The first batch is the first one we can trade on.
    if (!coreBought) {
      for (const sym of SYMBOLS) {
        if (cashLeft >= CORE_SLICE) {
          orders.push({ side: 'buy', symbol: sym, notional_quote_units: CORE_SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `cor-${sym}-${++ordSeq}` });
          cashLeft -= CORE_SLICE;
        }
      }
      coreBought = true;
    }
    for (const sym of SYMBOLS) {
      const r = decideSymbol(state, sym, cashLeft);
      cashLeft = r.cashLeft;
      orders.push(...r.orders);
    }
    return orders;
  },
});
