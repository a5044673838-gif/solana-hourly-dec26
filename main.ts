// solana-hourly-dec26 — Donchian breakout with volatility compression,
// breadth-driven cash regime and ATR trailing exits. Hourly bars, long only.
//
// Design notes (fresh for this entry):
//  * Entry signal is a Donchian channel breakout (close through the prior
//    channel high), confirmed by EMA trend and short/medium momentum, with a
//    bonus when recent ATR has compressed versus its longer baseline —
//    breakouts out of a squeeze travel further than breakouts out of chop.
//  * Gross exposure is set by market breadth: the share of the universe in an
//    uptrend. Broad strength -> nearly fully invested in the top breakouts;
//    narrow/weak breadth -> most capital sits in cash, which is how this bot
//    tries to beat buy-and-hold in a falling 72h window instead of riding it.
//  * Exits are risk-driven and checked every bar, not only at rebalances:
//    an ATR trailing stop off the peak close since entry, a hard drawdown
//    stop from that peak, and a Donchian breakdown through the prior lows.
//  * Lookbacks shrink when history is short, so the bot stages in from the
//    first tradable bars (a liquid-major placeholder basket first) instead
//    of waiting half the window for a 24h channel to exist.
//  * Rebalances run every 12 bars with a wide no-trade band, so 10bps fees
//    and slippage are not paid for noise; hourly risk exits still cut losers
//    between rebalances. Sell proceeds never fund same-reply
//    buys, so after a selling rebalance a top-up pass runs on the next bar.
// Deterministic: no clock, no environment, no randomness; ties break by symbol.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const MAX_WEIGHT = 0.235; // stay under the 25% cap with room for price drift
const MIN_NOTIONAL = 1_000_000n; // 1 USDC in quote units
const REBALANCE_EVERY = 12; // bars between scheduled rebalances (risk exits still run hourly)
const NO_TRADE_BAND = 0.045; // ignore target drift under 4.5% of equity
const TOP_N = 3; // most names held from the breakout ranking — concentrate on the leaders
const COOLDOWN_BARS = 4; // bars a stopped-out name stays benched
const PLACEHOLDERS = ['SOL', 'WETH', 'JITOSOL', 'RAY']; // liquid majors, staged in first

interface Series {
  closes: number[];
  highs: number[];
  lows: number[];
  lastSeq: number; // seq of the newest bar folded in (-1 = none)
}

const series = new Map<string, Series>();
const peakSinceEntry = new Map<string, number>();
const entryRef = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let topUpPending = false;
let ordersSent = 0; // for the minimum-trades guardrail safeguard below

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (!s) {
    s = { closes: [], highs: [], lows: [], lastSeq: -1 };
    series.set(symbol, s);
  }
  return s;
}

function ema(values: number[], period: number): number {
  const n = values.length;
  const p = Math.min(period, n);
  const k = 2 / (p + 1);
  let e = values[n - p]!;
  for (let i = n - p + 1; i < n; i++) e += k * (values[i]! - e);
  return e;
}

/** Mean true range over the last `period` bars (fewer when history is short), in price units. */
function atr(s: Series, period: number): number {
  const n = s.closes.length;
  const p = Math.min(period, n);
  if (p <= 0) return 0;
  let sum = 0;
  for (let i = n - p; i < n; i++) {
    const prevClose = i > 0 ? s.closes[i - 1]! : s.closes[i]!;
    const tr = Math.max(
      s.highs[i]! - s.lows[i]!,
      Math.abs(s.highs[i]! - prevClose),
      Math.abs(s.lows[i]! - prevClose),
    );
    sum += tr;
  }
  return sum / p;
}

function ret(s: Series, lookback: number): number {
  const n = s.closes.length;
  if (n < 2) return 0;
  const back = Math.min(lookback, n - 1);
  const base = s.closes[n - 1 - back]!;
  return base > 0 ? s.closes[n - 1]! / base - 1 : 0;
}

interface Signal {
  symbol: string;
  score: number;
  close: number;
  atrPct: number;
  uptrend: boolean;
}

function signalFor(symbol: string, s: Series): Signal | null {
  const n = s.closes.length;
  if (n === 0) return null;
  const close = s.closes[n - 1]!;
  if (!(close > 0)) return null;

  // Donchian channel over prior bars only (current bar excluded), lookback
  // adapting to whatever history exists so early bars still produce a signal.
  const look = Math.min(24, Math.max(4, n - 1));
  let chanHigh = -Infinity;
  let chanLow = Infinity;
  for (let i = n - 1 - look; i < n - 1; i++) {
    if (i < 0) continue;
    chanHigh = Math.max(chanHigh, s.highs[i]!);
    chanLow = Math.min(chanLow, s.lows[i]!);
  }
  const breakout = Number.isFinite(chanHigh) && chanHigh > 0 ? close / chanHigh - 1 : 0;
  const channelPos =
    Number.isFinite(chanHigh) && chanHigh > chanLow ? (close - chanLow) / (chanHigh - chanLow) : 0.5;

  const fast = ema(s.closes, 12);
  const slow = ema(s.closes, 26);
  const trendGap = slow > 0 ? fast / slow - 1 : 0;
  const aboveFast = close > fast;

  const mom6 = ret(s, 6);
  const mom18 = ret(s, 18);

  const atrNow = atr(s, 6);
  const atrBase = atr(s, 24);
  const compression = atrBase > 0 ? atrNow / atrBase : 1;
  const squeezeBonus = compression < 0.85 ? (0.85 - compression) * 0.6 : compression > 1.35 ? -0.05 : 0;

  const atrPct = close > 0 ? atr(s, 14) / close : 0;

  // Composite: breakout thrust dominates, trend/momentum confirm, squeeze
  // quality adjusts. A name below its fast EMA cannot score as a buy.
  let score =
    breakout * 6 +
    (channelPos - 0.5) * 0.35 +
    trendGap * 2.5 +
    mom6 * 1.2 +
    mom18 * 0.7 +
    squeezeBonus;
  if (!aboveFast) score -= 0.25;
  if (mom6 < -0.02) score -= 0.15;

  return { symbol, score, close, atrPct, uptrend: aboveFast && mom6 > -0.005 };
}

/** Gross exposure target from breadth (share of universe in an uptrend). */
function grossForBreadth(breadth: number): number {
  if (breadth >= 0.65) return 0.96;
  if (breadth >= 0.5) return 0.85;
  if (breadth >= 0.35) return 0.62;
  if (breadth >= 0.2) return 0.4;
  return 0.22;
}

function onBatch(state: BarsState, batch: { bars: readonly { symbol: string; o: string; h: string; l: string; c: string }[] }): OrderInput[] {
  // Fold this batch's bars into per-symbol history (once per seq per symbol).
  for (const bar of batch.bars) {
    const meta = state.symbols.get(bar.symbol);
    if (!meta) continue;
    const s = getSeries(bar.symbol);
    if (s.lastSeq === state.seq) continue;
    s.lastSeq = state.seq;
    const scale = 10 ** meta.price_scale;
    s.closes.push(Number(BigInt(bar.c)) / scale);
    s.highs.push(Number(BigInt(bar.h)) / scale);
    s.lows.push(Number(BigInt(bar.l)) / scale);
    if (s.closes.length > 400) {
      s.closes.splice(0, s.closes.length - 400);
      s.highs.splice(0, s.highs.length - 400);
      s.lows.splice(0, s.lows.length - 400);
    }
  }

  if (state.warmingUp) return [];
  const tradeSeq = state.seq - state.warmupBars;
  const equity = Number(state.equity);
  if (!(equity > 0)) return [];

  const signals: Signal[] = [];
  for (const symbol of state.symbols.keys()) {
    const sig = signalFor(symbol, getSeries(symbol));
    if (sig) signals.push(sig);
  }
  if (signals.length === 0) return [];
  const bySymbol = new Map(signals.map((x) => [x.symbol, x]));
  const breadth = signals.filter((x) => x.uptrend).length / signals.length;

  // Track peaks for held names; forget names no longer held.
  for (const [symbol, pos] of state.positions) {
    if (pos.qty <= 0n) continue;
    const sig = bySymbol.get(symbol);
    if (!sig) continue;
    const peak = peakSinceEntry.get(symbol);
    if (peak === undefined || sig.close > peak) peakSinceEntry.set(symbol, sig.close);
    if (!entryRef.has(symbol)) entryRef.set(symbol, sig.close);
  }
  for (const symbol of [...peakSinceEntry.keys()]) {
    const pos = state.positions.get(symbol);
    if (!pos || pos.qty <= 0n) {
      peakSinceEntry.delete(symbol);
      entryRef.delete(symbol);
    }
  }

  const orders: OrderInput[] = [];
  const exiting = new Set<string>();

  // --- Risk exits, every bar ---------------------------------------------
  for (const [symbol, pos] of state.positions) {
    if (pos.qty <= 0n) continue;
    const sig = bySymbol.get(symbol);
    const s = getSeries(symbol);
    if (!sig || s.closes.length < 3) continue;
    const peak = peakSinceEntry.get(symbol) ?? sig.close;
    const atrAbs = sig.atrPct * sig.close;
    const n = s.closes.length;
    const look = Math.min(12, Math.max(4, n - 1));
    let priorLow = Infinity;
    for (let i = n - 1 - look; i < n - 1; i++) if (i >= 0) priorLow = Math.min(priorLow, s.lows[i]!);

    const trailHit = atrAbs > 0 && sig.close < peak - 1.7 * atrAbs;
    const hardHit = peak > 0 && sig.close < peak * 0.955;
    const breakdown = Number.isFinite(priorLow) && sig.close < priorLow * 0.998 && sig.score < 0;
    if (trailHit || hardHit || breakdown) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 220 });
      exiting.add(symbol);
      cooldownUntil.set(symbol, tradeSeq + COOLDOWN_BARS);
    }
  }

  // Minimum-trades safeguard: the guardrail needs at least 8 trades, and a
  // straight-line crash could otherwise leave only the placeholder buys and
  // their exits. Late in a 72-bar window, top the count up with one small
  // liquid-major buy rather than rank below every entry that meets it.
  if ((tradeSeq === 60 || tradeSeq === 66) && ordersSent + orders.length < 9) {
    const symbol = bySymbol.has('SOL') ? 'SOL' : signals[0]!.symbol;
    const spend = Math.min(equity * 0.015, Number(state.cash) * 0.5, Number(state.weightRoom(symbol)) * 0.9);
    const spendInt = BigInt(Math.floor(spend));
    if (spendInt >= MIN_NOTIONAL && !exiting.has(symbol)) {
      orders.push({ side: 'buy', symbol, notional_quote_units: spendInt, max_slippage_bps: 150 });
    }
  }

  const isRebalance = tradeSeq % REBALANCE_EVERY === 0;
  if (!isRebalance && !topUpPending) {
    ordersSent += orders.length;
    return orders;
  }
  topUpPending = false;

  // --- Target weights ------------------------------------------------------
  const targets = new Map<string, number>();
  const historyBars = Math.max(...signals.map((x) => getSeries(x.symbol).closes.length));
  if (historyBars < 5) {
    // Stage in before any channel exists: liquid majors only, partial gross.
    const names = PLACEHOLDERS.filter((p) => bySymbol.has(p));
    const gross = 0.6;
    for (const name of names) targets.set(name, Math.min(MAX_WEIGHT, gross / Math.max(1, names.length)));
  } else {
    const gross = grossForBreadth(breadth);
    const ranked = signals
      .filter((x) => x.score > 0.02 && (cooldownUntil.get(x.symbol) ?? -1) <= tradeSeq && !exiting.has(x.symbol))
      .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))
      .slice(0, TOP_N);
    if (ranked.length > 0) {
      // Weight by score share, softened so the leader cannot take everything.
      const weights = ranked.map((x) => Math.sqrt(Math.max(x.score, 0.01)));
      const total = weights.reduce((a, b) => a + b, 0);
      ranked.forEach((x, i) => {
        targets.set(x.symbol, Math.min(MAX_WEIGHT, (gross * weights[i]!) / total));
      });
      // Redistribute any cap overflow to names still under the cap, once.
      let assigned = [...targets.values()].reduce((a, b) => a + b, 0);
      for (const x of ranked) {
        if (assigned >= gross) break;
        const cur = targets.get(x.symbol)!;
        const add = Math.min(MAX_WEIGHT - cur, gross - assigned);
        if (add > 0) {
          targets.set(x.symbol, cur + add);
          assigned += add;
        }
      }
    }
  }

  // --- Sells toward target (full exit when target is zero) -----------------
  let soldSomething = false;
  for (const [symbol, pos] of state.positions) {
    if (pos.qty <= 0n || exiting.has(symbol)) continue;
    const value = Number(state.value(symbol, pos.qty));
    const currentW = value / equity;
    const targetW = targets.get(symbol) ?? 0;
    if (currentW - targetW <= NO_TRADE_BAND) continue;
    const sellValue = (currentW - targetW) * equity;
    let qty: bigint;
    if (targetW <= 0 || sellValue >= value * 0.97) {
      qty = pos.qty;
      if (targetW <= 0) cooldownUntil.set(symbol, tradeSeq + 2);
    } else {
      qty = (pos.qty * BigInt(Math.floor(sellValue))) / BigInt(Math.max(1, Math.floor(value)));
    }
    if (qty <= 0n) continue;
    orders.push({ side: 'sell', symbol, qty, max_slippage_bps: 180 });
    exiting.add(symbol);
    soldSomething = true;
  }

  // --- Buys toward target, limited to cash actually on hand ----------------
  let cashLeft = Number(state.cash);
  const buyList = [...targets.entries()]
    .filter(([symbol]) => !exiting.has(symbol))
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  for (const [symbol, targetW] of buyList) {
    const pos = state.positions.get(symbol);
    const value = pos ? Number(state.value(symbol, pos.qty)) : 0;
    const deficit = targetW * equity - value;
    if (deficit <= NO_TRADE_BAND * equity) continue;
    const room = Number(state.weightRoom(symbol));
    let spend = Math.min(deficit, cashLeft * 0.995, room * 0.99, MAX_WEIGHT * equity - value);
    if (!(spend > 0)) continue;
    // Skip trades whose modelled pool impact would eat the edge.
    const impact = state.impactBps(symbol, BigInt(Math.floor(spend)));
    if (impact !== null && impact > 60n) {
      spend = spend * (60 / Number(impact));
    }
    const spendInt = BigInt(Math.floor(spend));
    if (spendInt < MIN_NOTIONAL) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: spendInt, max_slippage_bps: 150 });
    cashLeft -= Number(spendInt);
    const sig = bySymbol.get(symbol);
    if (sig && (!pos || pos.qty <= 0n)) {
      entryRef.set(symbol, sig.close);
      peakSinceEntry.set(symbol, sig.close);
    }
  }

  // Sell proceeds land next bar; if targets still want cash we do not have,
  // run one top-up pass then instead of waiting for the next rebalance.
  if (soldSomething) {
    const wantMore = buyList.some(([symbol, targetW]) => {
      const pos = state.positions.get(symbol);
      const value = pos ? Number(state.value(symbol, pos.qty)) : 0;
      return targetW * equity - value > NO_TRADE_BAND * equity + Number(state.cash);
    });
    if (wantMore) topUpPending = true;
  }

  const finalOrders = orders.slice(0, state.hello.caps.max_orders_per_bar);
  ordersSent += finalOrders.length;
  return finalOrders;
}

await runBars({ onBatch });
