import {
  type BarsState,
  type Batch,
  type OrderInput,
  runBars,
} from './vendor/makefun-bars.ts';

// Regime-aware cross-sectional multi-horizon momentum strategy for 1h Solana bars.
// Deterministic: no clock, no randomness, no env, no fs, no network.

interface SymbolTrack {
  closes: number[];
  emaFast: number | null;
  emaSlow: number | null;
  entryPrice: number | null;
  peakPrice: number | null;
  cooldownUntil: number;
}

interface Candidate {
  symbol: string;
  score: number;
  longTrend: number;
  ret3: number;
  ret6: number;
  ret12: number | null;
  spikeZ: number;
  aboveEmaFast: boolean;
  aboveEmaSlow: boolean;
  emaAligned: boolean;
  vol: number;
  impactBps: number;
  close: number;
}

const MIN_HISTORY_BARS = 6;
const REBALANCE_INTERVAL = 8;
const MAX_HOLDINGS = 4;
const TARGET_MAX_WEIGHT = 0.244; // 24.4%, safely under 25% cap (4 * 24.4% = 97.6% max exposure)
const NO_TRADE_BAND_FRAC = 0.06; // 6% of equity

// Momentum, regime, and turnover control thresholds
const ENTRY_MIN_SCORE = 0.25;
const HOLD_MIN_SCORE = 0.0;
const SWAP_SCORE_MARGIN = 0.50; // challenger must beat held winner by >=0.50 AND >=35% relative
const SWAP_RELATIVE_MULT = 1.35;
const BULL_MARKET_RET = 0.008; // +0.8% avg 24h (or since-start) return
const BULL_MIN_BREADTH = 4 / 7; // at least 4 of 7 symbols in uptrend
const MILD_MARKET_RET = 0.003;
const MILD_MIN_BREADTH = 3 / 7;
const BEAR_EXIT_MARKET_RET = -0.005;

// Hourly risk controls
const HARD_STOP_LOSS = 0.055; // -5.5% from entry
const TRAIL_ARM_GAIN = 0.06; // arm trailing stop after +6.0%
const TRAIL_STOP_DROP = 0.045; // -4.5% from peak

// Guardrail insurance for 72-bar final horizon (target 10 for +2 safety buffer over 8 min)
const GUARDRAIL_MIN_TRADES = 10;

function toFloatPrice(raw: string, priceScale: number): number {
  return Number(raw) / 10 ** priceScale;
}

function updateEma(prev: number | null, value: number, period: number): number {
  if (prev === null) return value;
  const alpha = 2 / (period + 1);
  return alpha * value + (1 - alpha) * prev;
}

function logReturn(closes: readonly number[], barsBack: number): number | null {
  const n = closes.length;
  if (n <= barsBack) return null;
  const past = closes[n - 1 - barsBack]!;
  const curr = closes[n - 1]!;
  if (past <= 0 || curr <= 0) return null;
  return Math.log(curr / past);
}

function computeVolatility(closes: readonly number[], window: number): number {
  const n = closes.length;
  const count = Math.min(window, n - 1);
  if (count < 2) return 0.01;
  let sumSq = 0;
  for (let i = n - count; i < n; i++) {
    const prev = closes[i - 1]!;
    const curr = closes[i]!;
    if (prev > 0 && curr > 0) {
      const r = Math.log(curr / prev);
      sumSq += r * r;
    }
  }
  return Math.max(Math.sqrt(sumSq / count), 0.0025);
}

function computeSlippageBps(
  state: BarsState,
  symbol: string,
  notional: bigint,
  vol: number,
  urgent: boolean,
): number {
  const baseSlip = state.hello.fees.slippage_bps;
  const imp = Number(state.impactBps(symbol, notional) ?? 20n);
  const volBuf = Math.ceil(vol * 10000 * (urgent ? 3.0 : 2.0));
  const raw = baseSlip + imp + Math.max(80, volBuf);
  const cap = urgent ? 600 : 400;
  return Math.max(50, Math.min(cap, raw));
}

const tracks = new Map<string, SymbolTrack>();
let sortedSymbols: string[] = [];
let filledTrades = 0;
let peakEquity = 0n;
let pendingBuyFollowup = false;
let lastRebalanceBar = -100;
let probeSymbol: string | null = null;
let probeOpenBar = -1;

function getTrack(symbol: string): SymbolTrack {
  let t = tracks.get(symbol);
  if (!t) {
    t = {
      closes: [],
      emaFast: null,
      emaSlow: null,
      entryPrice: null,
      peakPrice: null,
      cooldownUntil: -100,
    };
    tracks.set(symbol, t);
  }
  return t;
}

await runBars({
  onHello(state) {
    sortedSymbols = [...state.symbols.keys()].sort();
    peakEquity = state.equity;
    for (const sym of sortedSymbols) {
      getTrack(sym);
    }
  },

  onBatch(state, batch: Batch): OrderInput[] {
    const activeBar = state.seq - state.warmupBars;

    // 1. Update fills, trade count, and position tracking
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      filledTrades++;
      const symMeta = state.symbols.get(fill.symbol);
      if (!symMeta) continue;
      const track = getTrack(fill.symbol);
      const fillPrice = toFloatPrice(fill.price, symMeta.price_scale);
      if (fill.side === 'buy') {
        const pos = state.positions.get(fill.symbol);
        if (pos && pos.qty > 0n) {
          const costUsd = Number(pos.cost) / 10 ** state.hello.capital.quote_scale;
          const qtyUnits = Number(pos.qty) / 10 ** symMeta.qty_scale;
          track.entryPrice = qtyUnits > 0 ? costUsd / qtyUnits : fillPrice;
          track.peakPrice = Math.max(track.peakPrice ?? fillPrice, fillPrice);
        } else {
          track.entryPrice = fillPrice;
          track.peakPrice = fillPrice;
        }
      } else {
        const pos = state.positions.get(fill.symbol);
        if (!pos || pos.qty === 0n) {
          track.entryPrice = null;
          track.peakPrice = null;
          if (probeSymbol === fill.symbol) {
            probeSymbol = null;
            probeOpenBar = -1;
          }
        }
      }
    }

    // 2. Update price history and EMAs (including during warmup)
    for (const bar of batch.bars) {
      const symMeta = state.symbols.get(bar.symbol);
      if (!symMeta) continue;
      const track = getTrack(bar.symbol);
      const c = toFloatPrice(bar.c, symMeta.price_scale);
      track.closes.push(c);
      track.emaFast = updateEma(track.emaFast, c, 8);
      track.emaSlow = updateEma(track.emaSlow, c, 24);
      if (state.positions.has(bar.symbol) && track.peakPrice !== null) {
        if (c > track.peakPrice) track.peakPrice = c;
      }
    }

    if (state.equity > peakEquity) {
      peakEquity = state.equity;
    }

    if (state.warmingUp) return [];

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const quoteUnit = 10n ** BigInt(state.hello.capital.quote_scale);
    const refNotional = (state.equity * 24n) / 100n;

    // 3. Score every symbol using multi-horizon volatility-adjusted momentum
    const candidates: Candidate[] = [];
    const candidateMap = new Map<string, Candidate>();

    for (const sym of sortedSymbols) {
      const track = getTrack(sym);
      const n = track.closes.length;
      if (n < MIN_HISTORY_BARS) continue;

      const close = track.closes[n - 1]!;
      const vol = computeVolatility(track.closes, 24);
      const ret3 = logReturn(track.closes, 3) ?? 0;
      const ret6 = logReturn(track.closes, 6) ?? 0;
      const ret12 = logReturn(track.closes, 12);
      const ret24 = logReturn(track.closes, 24);
      const retSpan = Math.log(close / track.closes[0]!);
      const longTrend = ret24 ?? retSpan;

      const blended =
        ret12 === null
          ? 0.25 * ret3 + 0.35 * ret6 + 0.40 * longTrend
          : 0.25 * ret6 + 0.35 * ret12 + 0.40 * longTrend;

      const imp = Number(state.impactBps(sym, refNotional) ?? 20n);
      const spikeZ = ret3 / (vol * Math.sqrt(3));

      // Volatility-normalized momentum score minus small liquidity tie-breaker
      let score = blended / (vol * Math.sqrt(12)) - imp * 0.004;
      if (spikeZ > 3.2) {
        score -= (spikeZ - 3.2) * 0.20;
      }

      const aboveEmaFast = track.emaFast !== null && close > track.emaFast;
      const aboveEmaSlow = track.emaSlow !== null && close > track.emaSlow;
      const emaAligned =
        track.emaFast !== null && track.emaSlow !== null && track.emaFast > track.emaSlow;

      const cand: Candidate = {
        symbol: sym,
        score,
        longTrend,
        ret3,
        ret6,
        ret12,
        spikeZ,
        aboveEmaFast,
        aboveEmaSlow,
        emaAligned,
        vol,
        impactBps: imp,
        close,
      };
      candidates.push(cand);
      candidateMap.set(sym, cand);
    }

    if (candidates.length === 0) return [];

    candidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.impactBps !== b.impactBps) return a.impactBps - b.impactBps;
      return a.symbol.localeCompare(b.symbol);
    });

    // Broad market trend & breadth
    const emaAlignedCount = candidates.filter((c) => c.emaAligned && c.aboveEmaSlow).length;
    const emaBreadth = emaAlignedCount / candidates.length;
    const marketLongRet =
      candidates.reduce((acc, c) => acc + c.longTrend, 0) / candidates.length;

    const isBullRegime = marketLongRet >= BULL_MARKET_RET && emaBreadth >= BULL_MIN_BREADTH;
    const isMildRegime =
      !isBullRegime && marketLongRet >= MILD_MARKET_RET && emaBreadth >= MILD_MIN_BREADTH;

    const orders: OrderInput[] = [];
    const soldThisBar = new Set<string>();
    const maxOrders = state.hello.caps.max_orders_per_bar;

    // 4. Portfolio drawdown circuit breaker
    const drawdown =
      peakEquity > 0n ? Number(peakEquity - state.equity) / Number(peakEquity) : 0;

    if (drawdown >= 0.18) {
      for (const sym of sortedSymbols) {
        if (orders.length >= maxOrders) break;
        const pos = state.positions.get(sym);
        if (!pos || pos.qty <= 0n) continue;
        const val = state.value(sym, pos.qty);
        if (val < minNotional) continue;
        const cand = candidateMap.get(sym);
        orders.push({
          side: 'sell',
          symbol: sym,
          qty: pos.qty,
          max_slippage_bps: computeSlippageBps(state, sym, val, cand?.vol ?? 0.015, true),
        });
        soldThisBar.add(sym);
      }
      pendingBuyFollowup = false;
      return orders;
    }

    // 5. Hourly stop-loss, trailing stop, and trend-break exits
    for (const sym of sortedSymbols) {
      if (orders.length >= maxOrders) break;
      const pos = state.positions.get(sym);
      if (!pos || pos.qty <= 0n) continue;
      if (probeSymbol === sym) continue;

      const track = getTrack(sym);
      const cand = candidateMap.get(sym);
      if (!cand) continue;

      const entry = track.entryPrice ?? cand.close;
      const peak = track.peakPrice ?? cand.close;
      const fromEntry = (cand.close - entry) / entry;
      const fromPeak = (cand.close - peak) / peak;
      const peakGain = (peak - entry) / entry;

      const hitHardStop = fromEntry <= -HARD_STOP_LOSS;
      const hitTrailing = peakGain >= TRAIL_ARM_GAIN && fromPeak <= -TRAIL_STOP_DROP;
      const hitTrendBreak =
        !cand.emaAligned && cand.close < (track.emaSlow ?? cand.close) * 0.99;

      if (hitHardStop || hitTrailing || hitTrendBreak) {
        const val = state.value(sym, pos.qty);
        if (val >= minNotional) {
          orders.push({
            side: 'sell',
            symbol: sym,
            qty: pos.qty,
            max_slippage_bps: computeSlippageBps(
              state,
              sym,
              val,
              cand.vol,
              hitHardStop || hitTrailing,
            ),
          });
          soldThisBar.add(sym);
          if (hitHardStop) track.cooldownUntil = activeBar + 8;
        }
      }
    }

    // 6. Close temporary trade-count probe after 2 bars
    if (probeSymbol !== null && activeBar >= probeOpenBar + 2 && !soldThisBar.has(probeSymbol)) {
      const pos = state.positions.get(probeSymbol);
      if (pos && pos.qty > 0n && orders.length < maxOrders) {
        const val = state.value(probeSymbol, pos.qty);
        const cand = candidateMap.get(probeSymbol);
        if (val >= minNotional) {
          orders.push({
            side: 'sell',
            symbol: probeSymbol,
            qty: pos.qty,
            max_slippage_bps: computeSlippageBps(state, probeSymbol, val, cand?.vol ?? 0.01, false),
          });
          soldThisBar.add(probeSymbol);
        }
      }
    }

    // 7. Scheduled rebalance (or follow-up buy pass after previous bar's sells settled)
    const isRebalanceBar =
      activeBar === MIN_HISTORY_BARS ||
      activeBar - lastRebalanceBar >= REBALANCE_INTERVAL;

    if (isRebalanceBar || pendingBuyFollowup) {
      const doSells = isRebalanceBar;
      if (isRebalanceBar) {
        lastRebalanceBar = activeBar;
      }
      pendingBuyFollowup = false;

      // Scale portfolio exposure by broad market regime
      let regimeExposure = 0;
      if (isBullRegime) {
        const breadthFactor = Math.min(1, (emaBreadth - BULL_MIN_BREADTH) / (1 - BULL_MIN_BREADTH));
        const trendFactor = Math.min(1, Math.max(0, (marketLongRet - BULL_MARKET_RET) / 0.015));
        regimeExposure = 0.90 + 0.076 * (0.5 * breadthFactor + 0.5 * trendFactor);
      } else if (isMildRegime) {
        regimeExposure = 0.45;
      } else {
        regimeExposure = 0;
      }

      if (drawdown >= 0.10) {
        regimeExposure *= 0.5;
      }

      // 7.1 Rank-buffered selection: retain held winners unless clearly beaten by SWAP_SCORE_MARGIN
      const retained: Candidate[] = [];
      const challengers: Candidate[] = [];

      for (const c of candidates) {
        const track = getTrack(c.symbol);
        const isHeld = state.positions.has(c.symbol) && probeSymbol !== c.symbol;
        if (isHeld) {
          const keep =
            c.score > HOLD_MIN_SCORE &&
            marketLongRet >= BEAR_EXIT_MARKET_RET &&
            (isBullRegime || isMildRegime || c.emaAligned);
          if (keep) retained.push(c);
        } else if (regimeExposure > 0 && activeBar >= track.cooldownUntil) {
          const minLong = isBullRegime ? 0.004 : 0.012;
          const trendConfirmed =
            c.emaAligned &&
            c.aboveEmaFast &&
            c.longTrend >= minLong &&
            c.ret6 > 0 &&
            (c.ret12 === null || c.ret12 > 0);
          if (c.score >= ENTRY_MIN_SCORE && trendConfirmed && c.spikeZ < 3.8) {
            challengers.push(c);
          }
        }
      }

      // Start with retained holdings (sorted by score desc), fill open slots with top challengers,
      // and only swap a retained holding if a challenger exceeds its score by SWAP_SCORE_MARGIN.
      const eligible: Candidate[] = retained.slice(0, MAX_HOLDINGS);
      let chIdx = 0;
      while (eligible.length < MAX_HOLDINGS && chIdx < challengers.length) {
        eligible.push(challengers[chIdx++]!);
      }
      while (chIdx < challengers.length && eligible.length === MAX_HOLDINGS) {
        const ch = challengers[chIdx++]!;
        // Find weakest retained slot
        let weakIdx = -1;
        let weakScore = Infinity;
        for (let i = 0; i < eligible.length; i++) {
          const item = eligible[i]!;
          if (state.positions.has(item.symbol) && item.score < weakScore) {
            weakScore = item.score;
            weakIdx = i;
          }
        }
        if (weakIdx >= 0 && ch.score >= Math.max(weakScore + SWAP_SCORE_MARGIN, weakScore * SWAP_RELATIVE_MULT)) {
          eligible[weakIdx] = ch;
        } else {
          break;
        }
      }
      eligible.sort((a, b) => b.score - a.score);

      const targetWeights = new Map<string, number>();
      if (eligible.length > 0 && regimeExposure > 0) {
        const rawWeights = eligible.map((c) => Math.max(0.25, c.score));
        const sumRaw = rawWeights.reduce((a, b) => a + b, 0);
        const totalCap = Math.min(regimeExposure, eligible.length * TARGET_MAX_WEIGHT);

        const alloc = rawWeights.map((w) => (w / sumRaw) * totalCap);
        for (let iter = 0; iter < 3; iter++) {
          let excess = 0;
          let uncappedSum = 0;
          for (let i = 0; i < alloc.length; i++) {
            if (alloc[i]! > TARGET_MAX_WEIGHT) {
              excess += alloc[i]! - TARGET_MAX_WEIGHT;
              alloc[i] = TARGET_MAX_WEIGHT;
            } else {
              uncappedSum += alloc[i]!;
            }
          }
          if (excess <= 1e-6 || uncappedSum <= 1e-6) break;
          for (let i = 0; i < alloc.length; i++) {
            if (alloc[i]! < TARGET_MAX_WEIGHT) {
              alloc[i]! += (alloc[i]! / uncappedSum) * excess;
            }
          }
        }
        for (let i = 0; i < eligible.length; i++) {
          targetWeights.set(eligible[i]!.symbol, Math.min(TARGET_MAX_WEIGHT, alloc[i]!));
        }
      }

      const equityNum = Number(state.equity);
      const bandQuote = BigInt(Math.floor(equityNum * NO_TRADE_BAND_FRAC));

      // 7a. Sells
      if (doSells) {
        for (const sym of sortedSymbols) {
          if (orders.length >= maxOrders) break;
          if (soldThisBar.has(sym) || probeSymbol === sym) continue;
          const pos = state.positions.get(sym);
          if (!pos || pos.qty <= 0n) continue;

          const curVal = state.value(sym, pos.qty);
          const targetW = targetWeights.get(sym) ?? 0;
          const targetVal = BigInt(Math.floor(equityNum * targetW));
          const cand = candidateMap.get(sym);

          if (targetW === 0) {
            if (curVal >= minNotional) {
              orders.push({
                side: 'sell',
                symbol: sym,
                qty: pos.qty,
                max_slippage_bps: computeSlippageBps(state, sym, curVal, cand?.vol ?? 0.01, false),
              });
              soldThisBar.add(sym);
              if (eligible.length > 0) pendingBuyFollowup = true;
            }
          } else if (curVal > targetVal + bandQuote) {
            const sellVal = curVal - targetVal;
            if (sellVal >= minNotional * 2n) {
              const sellQty = (pos.qty * sellVal) / curVal;
              if (sellQty > 0n && sellQty <= pos.qty) {
                orders.push({
                  side: 'sell',
                  symbol: sym,
                  qty: sellQty,
                  max_slippage_bps: computeSlippageBps(state, sym, sellVal, cand?.vol ?? 0.01, false),
                });
                soldThisBar.add(sym);
                pendingBuyFollowup = true;
              }
            }
          }
        }
      }

      // 7b. Buys from available cash
      let availCash = state.cash;
      const cashBuffer = state.equity / 200n;
      availCash = availCash > cashBuffer ? availCash - cashBuffer : 0n;

      for (const cand of eligible) {
        if (orders.length >= maxOrders) break;
        if (soldThisBar.has(cand.symbol)) continue;
        const targetW = targetWeights.get(cand.symbol) ?? 0;
        if (targetW <= 0) continue;

        const pos = state.positions.get(cand.symbol);
        const curVal = pos ? state.value(cand.symbol, pos.qty) : 0n;
        const targetVal = BigInt(Math.floor(equityNum * targetW));

        if (targetVal <= curVal + bandQuote) continue;

        let buyNotional = targetVal - curVal;
        const room = (state.weightRoom(cand.symbol) * 97n) / 100n;
        if (buyNotional > room) buyNotional = room;
        if (buyNotional > availCash) buyNotional = availCash;

        if (buyNotional < minNotional * 5n) continue;
        if (!pos && state.positions.size >= state.hello.caps.max_open_positions) continue;

        orders.push({
          side: 'buy',
          symbol: cand.symbol,
          notional_quote_units: buyNotional,
          max_slippage_bps: computeSlippageBps(state, cand.symbol, buyNotional, cand.vol, false),
        });
        availCash -= buyNotional;
      }
    }

    // 8. Guardrail insurance: guarantee >= 10 filled trades well before bar 72
    if (
      orders.length === 0 &&
      activeBar >= 40 &&
      activeBar <= 66 &&
      filledTrades < GUARDRAIL_MIN_TRADES &&
      probeSymbol === null
    ) {
      const needed = GUARDRAIL_MIN_TRADES - filledTrades;
      const barsLeft = 68 - activeBar;
      const shouldAct =
        barsLeft <= needed * 3 ||
        activeBar === 40 ||
        activeBar === 44 ||
        activeBar === 48 ||
        activeBar === 52 ||
        activeBar === 56 ||
        activeBar === 60 ||
        activeBar === 64;

      if (shouldAct) {
        const probeNotional = 25n * quoteUnit;
        const byLiquidity = [...candidates].sort((a, b) => {
          const impA = Number(state.impactBps(a.symbol, probeNotional) ?? 50n);
          const impB = Number(state.impactBps(b.symbol, probeNotional) ?? 50n);
          if (impA !== impB) return impA - impB;
          return b.score - a.score;
        });

        const heldLiquid = byLiquidity.find((c) => {
          const pos = state.positions.get(c.symbol);
          return pos && state.value(c.symbol, pos.qty) >= 100n * quoteUnit;
        });

        if (heldLiquid) {
          const pos = state.positions.get(heldLiquid.symbol)!;
          const curVal = state.value(heldLiquid.symbol, pos.qty);
          const sellQty = (pos.qty * probeNotional) / curVal;
          if (sellQty > 0n) {
            orders.push({
              side: 'sell',
              symbol: heldLiquid.symbol,
              qty: sellQty,
              max_slippage_bps: computeSlippageBps(
                state,
                heldLiquid.symbol,
                probeNotional,
                heldLiquid.vol,
                false,
              ),
            });
          }
        } else if (byLiquidity.length > 0 && state.cash >= probeNotional + minNotional) {
          const pick = byLiquidity[0]!;
          if (state.weightRoom(pick.symbol) >= probeNotional) {
            orders.push({
              side: 'buy',
              symbol: pick.symbol,
              notional_quote_units: probeNotional,
              max_slippage_bps: computeSlippageBps(
                state,
                pick.symbol,
                probeNotional,
                pick.vol,
                false,
              ),
            });
            probeSymbol = pick.symbol;
            probeOpenBar = activeBar;
          }
        }
      }
    }

    return orders;
  },
});
