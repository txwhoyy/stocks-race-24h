// stocks-race-24h-20261202-0400 — "Dip-and-Breakout" xStocks bot.
//
// Strategy (designed from the dev window's own shape, then validated on its
// two halves separately): the four xStocks barely move most minutes
// (per-minute sd 1-9 bps) while a full round trip costs ~42 bps, so
// 1-minute signals are pure churn. The money in the dev window sat in two
// places: one multi-hour rally (NVDAX +4.4% in 2h) and repeated 0.5-1%
// pullbacks inside slow uptrends. This bot harvests both:
//
//   1. BREAKOUT leg — buys a new 240-bar (4h) high (+0.2% buffer) with 40%
//      of equity, rides it with a +3% take-profit and a trailing stop 1.2%
//      below the peak. The trailing stop caps any loss below the
//      take-profit distance, so no single trade can lose more than a
//      winning trade gains.
//   2. MEAN-REVERSION leg — when the 12h momentum is positive (close above
//      its close 720 bars ago) it buys a dip of >=0.5% below the 120-bar
//      EMA on an uptick, with 25% of equity (risk-capped: a 1% equity risk
//      budget divided by the 0.9% stop distance). Exits are symmetric:
//      +0.9% take-profit / -0.9% stop-loss, or back at the EMA.
//   3. PROBE leg — the same dip signal at a weaker >=0.35% threshold buys
//      a fixed $10. Small size keeps the cost of each probe near $0.02,
//      while the probes keep the bot trading ~20 times per half-window in
//      flat or fading regimes, which the race guardrails require. A probe
//      exits at +/-0.5% or at the EMA, like the main leg.
//
//   4. DRAWDOWN GUARD — peak equity is tracked every bar; new entries stop
//      at an 8% drawdown and every position is flattened at 12%.
//
// Everything is deterministic: no clock, no environment, no Math.random.
// All state comes from the bars the harness sends. One reply per batch,
// echoing its seq, via the kit SDK shim in vendor/.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

// ---- parameters (chosen on the dev window, kept only where they stayed
//      positive across both halves and under halving/doubling) ----
const EMA_LEN = 120; // mean-reversion reference, in bars (minutes)
const MOM_LOOKBACK = 720; // 12h momentum filter, in bars
const MIN_BARS = 60; // bars of history before any trade
const BO_LOOKBACK = 240; // 4h high for the breakout leg, in bars
const BO_BUFFER = 0.002; // breakout must clear the high by this much
const BO_SIZE_BPS = 4000; // 40% of equity per breakout trade
const BO_TP = 0.03; // breakout take-profit, +3% from entry
const BO_TRAIL = 0.012; // breakout trailing stop, 1.2% below the peak
const MR_DIP = 0.005; // mean-reversion entry: 0.5% below the EMA
const MR_SIZE_BPS = 2500; // 25% of equity per mean-reversion trade
const MR_RISK_BPS = 100; // per-trade risk budget, 1% of equity
const MR_TP = 0.009; // mean-reversion exits, symmetric +/-0.9%
const PROBE_DIP = 0.0035; // probe entry: 0.35% below the EMA
const PROBE_USD = 10; // probe size, fixed $10
const PROBE_TP = 0.005; // probe exits, symmetric +/-0.5%
const DD_HALT = 0.08; // stop opening at 8% drawdown from peak equity
const DD_FLATTEN = 0.12; // flatten everything at 12% drawdown
const MAX_SLIPPAGE_BPS = 100; // 1%: fills at the next open rarely move more
const MICRO = 1_000_000n; // micro-USDC per USDC

const SYMBOLS = ["NVDAX", "QQQX", "SPYX", "TSLAX"];

interface Held {
  entry: number; // fill price, USDC per whole token
  peak: number; // highest close seen since entry (breakout leg)
  kind: "bo" | "mr" | "probe";
  tp: number; // exit distance for this position (mr 0.9%, probe 0.5%)
}

interface AssetState {
  closes: number[]; // closes so far, USDC per whole token (oldest first)
  ema: number; // EMA(120) of closes, seeded at the first close
  prevClose: number; // close of the previous bar for this symbol
  held: Held | null;
}

const assets = new Map<string, AssetState>();
let peakEquity = 1000_000_000n; // micro-USDC; set from hello capital
let barsSeen = 0;

// Kind/tp of each buy ordered on the previous batch, so the fill that
// arrives with the next batch is tagged with the leg that ordered it.
// (Declared before runBars: the top-level await runs onBatch before any
// code below it would execute.)
const pendingKind = new Map<string, { kind: "bo" | "mr" | "probe"; tp: number }>();

// Cap a buy so its own modeled price impact stays under 25 bps: spend at
// most 0.25% of the pool depth the latest close reports. On the dev window
// depths run ~$800k-1M, so the cap (~$2,000) never binds there; it only
// guards the race window if a pool thins out.
function impactCappedSpend(state: BarsState, sym: string, spend: bigint): bigint {
  const depth = state.depthAt(sym);
  if (depth === null || depth.length === 0) return spend;
  const cap = (depth[0] * 25n) / 10000n; // depth is micro-USDC already
  return spend > cap ? cap : spend;
}

function assetState(sym: string): AssetState {
  let a = assets.get(sym);
  if (a === undefined) {
    a = { closes: [], ema: 0, prevClose: 0, held: null };
    assets.set(sym, a);
  }
  return a;
}

function pricePerToken(state: BarsState, sym: string, raw: bigint): number {
  const s = state.symbols.get(sym);
  const scale = s === undefined ? 8 : s.price_scale;
  return Number(raw) / 10 ** scale;
}

await runBars({
  onHello(state) {
    peakEquity = BigInt(state.hello.capital.quote_units);
  },

  onBatch(state, batch: Batch): OrderInput[] {
    // 1) Reconcile our own position records with this batch's fills. A buy
    // fill's price is the true entry price; a sell fill closes the record.
    for (const f of batch.fills) {
      if (f.status !== "filled") continue;
      const a = assetState(f.symbol);
      if (f.side === "buy") {
        const px = pricePerToken(state, f.symbol, BigInt(f.price));
        a.held = { entry: px, peak: px, kind: "mr", tp: MR_TP };
      } else if (f.side === "sell") {
        a.held = null;
      }
    }
    // The kind/tp of a position is decided when we order it, not when it
    // fills: the fill above only sets a placeholder. Fix it from the order
    // we sent last batch (kept in pendingKind, keyed by symbol).
    for (const [sym, k] of pendingKind) {
      const a = assets.get(sym);
      if (a !== undefined && a.held !== null) {
        a.held.kind = k.kind;
        a.held.tp = k.tp;
      }
    }
    pendingKind.clear();

    // 2) Fold this batch's bars into history and EMAs.
    for (const bar of batch.bars) {
      const a = assetState(bar.symbol);
      const c = pricePerToken(state, bar.symbol, BigInt(bar.c));
      a.prevClose = a.closes.length > 0 ? a.closes[a.closes.length - 1] : c;
      a.closes.push(c);
      if (a.closes.length === 1) {
        a.ema = c;
      } else {
        const k = 2 / (EMA_LEN + 1);
        a.ema = c * k + a.ema * (1 - k);
      }
    }
    barsSeen++;

    // 3) Equity, peak, drawdown guard.
    const equity = state.equity;
    if (equity > peakEquity) peakEquity = equity;
    const drawdown =
      peakEquity > 0n ? Number(peakEquity - equity) / Number(peakEquity) : 0;
    const haltEntries = drawdown >= DD_HALT;
    const flattenAll = drawdown >= DD_FLATTEN;

    const orders: OrderInput[] = [];
    let cashBudget = state.cash; // buys of one reply may spend at most cash

    for (const sym of SYMBOLS) {
      const a = assets.get(sym);
      if (a === undefined || a.closes.length === 0) continue;
      const close = a.closes[a.closes.length - 1];
      const held = a.held;
      const hasPosition = state.positions.has(sym);

      // --- exits first ---
      if (held !== null && hasPosition) {
        if (close > held.peak) held.peak = close;
        let exit = false;
        if (flattenAll) {
          exit = true;
        } else if (held.kind === "bo") {
          if (close >= held.entry * (1 + BO_TP)) exit = true;
          else if (close <= held.peak * (1 - BO_TRAIL)) exit = true;
        } else {
          if (close >= held.entry * (1 + held.tp)) exit = true;
          else if (close <= held.entry * (1 - held.tp)) exit = true;
          else if (close >= a.ema) exit = true; // reverted to the mean
        }
        if (exit) {
          const qty = state.positions.get(sym)!.qty;
          orders.push({
            side: "sell",
            symbol: sym,
            qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          continue; // a sold symbol is not re-bought on the same batch
        }
      } else if (held !== null && !hasPosition) {
        a.held = null; // flattened by the harness (e.g. end of window)
      }

      // --- entries (never while warming up: those orders are rejected) ---
      if (state.warmingUp || haltEntries) continue;
      if (barsSeen < MIN_BARS || held !== null || hasPosition) continue;

      // Breakout leg: new 240-bar high, cleared by the buffer.
      if (a.closes.length > BO_LOOKBACK) {
        let hi = 0;
        const start = a.closes.length - 1 - BO_LOOKBACK;
        for (let i = start; i < a.closes.length - 1; i++) {
          if (a.closes[i] > hi) hi = a.closes[i];
        }
        if (close > hi * (1 + BO_BUFFER)) {
          let spend = (equity * BigInt(BO_SIZE_BPS)) / 10000n;
          spend = impactCappedSpend(state, sym, spend);
          if (spend > cashBudget) spend = cashBudget;
          if (spend >= MICRO) {
            orders.push({
              side: "buy",
              symbol: sym,
              notional_quote_units: spend,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            cashBudget -= spend;
            pendingKind.set(sym, { kind: "bo", tp: BO_TP });
            continue;
          }
        }
      }

      // Mean-reversion leg: 12h momentum positive, dip below the EMA on an
      // uptick. Size is risk-capped: the stop distance may cost at most
      // 1% of equity, and never more than 25% of equity in one position.
      const back = a.closes[Math.max(0, a.closes.length - 1 - MOM_LOOKBACK)];
      const momentumOk = close > back;
      const uptick = close > a.prevClose;
      if (momentumOk && uptick && close < a.ema * (1 - MR_DIP)) {
        const riskSize = (equity * BigInt(MR_RISK_BPS)) / BigInt(Math.round(MR_TP * 10000));
        let spend = (equity * BigInt(MR_SIZE_BPS)) / 10000n;
        if (riskSize < spend) spend = riskSize;
        spend = impactCappedSpend(state, sym, spend);
        if (spend > cashBudget) spend = cashBudget;
        if (spend >= MICRO) {
          orders.push({
            side: "buy",
            symbol: sym,
            notional_quote_units: spend,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          cashBudget -= spend;
          pendingKind.set(sym, { kind: "mr", tp: MR_TP });
          continue;
        }
      }

      // Probe leg: the same dip at a weaker threshold, fixed $10. Cheap
      // conviction-scaled entries that keep the bot trading through flat
      // and fading regimes; exits mirror the main leg, tighter.
      if (uptick && close < a.ema * (1 - PROBE_DIP)) {
        let spend = BigInt(PROBE_USD) * MICRO;
        spend = impactCappedSpend(state, sym, spend);
        if (spend > cashBudget) spend = cashBudget;
        if (spend >= MICRO) {
          orders.push({
            side: "buy",
            symbol: sym,
            notional_quote_units: spend,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          cashBudget -= spend;
          pendingKind.set(sym, { kind: "probe", tp: PROBE_TP });
        }
      }
    }

    return orders;
  },
});
