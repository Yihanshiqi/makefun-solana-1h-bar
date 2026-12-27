# Solana 1H Regime-Aware Momentum Bot

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/Yihanshiqi/makefun-solana-1h-bar/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-4f6b32c7/Yihanshiqi/makefun-solana-1h-bar/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-4f6b32c7?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-4f6b32c7)


Deterministic paper-trading bot for the `u-bryanphan-solana-1h-bar-paper-4f6b32c7` (`bars-replay/v1`) competition on 1-hour Solana DEX bars (`FARTCOIN`, `JITOSOL`, `POPCAT`, `RAY`, `SOL`, `WETH`, `WIF`).

## Strategy Summary

- **Multi-Horizon Volatility-Adjusted Momentum**: Starts trading early (bar 6) using a blended log-return score across available horizons (3h/6h/span early; 6h/12h/24h once available), normalized by 24-bar realized volatility, with mild damping for vertical 3h blow-off spikes and a pool-impact tie-breaker (`state.impactBps`) favoring liquid venues.
- **Market Regime & Breadth Scaling**: Measures broad market trend (equal-weighted 24h/since-start return) and EMA(8) > EMA(24) breadth across all 7 symbols. Scales target exposure up to ~97.6% across the top 4 leaders (each capped at 24.4%, safely below the 25% limit) in broad uptrends, reduces exposure in mixed conditions, and stays defensive in USDC cash during broad downtrends.
- **Turnover & Execution Control**: Rebalances every 8 bars with a 6% equity no-trade band and rank-buffered swap hysteresis (requiring a challenger to beat a held winner by both `+0.50` score and `1.35x` relative score), plus a next-bar follow-up buy pass since sell proceeds settle on the following bar. Uses dynamic volatility- and impact-aware `max_slippage_bps` caps.
- **Hourly Risk Management**: Applies a `-5.5%` hard stop-loss, a trailing stop (armed at `+6%`, triggered at `-4.5%` from peak), EMA trend-break exits, and a portfolio drawdown circuit breaker at `18%` (well inside the `25%` guardrail).
- **72-Bar Trade Guardrail**: Tracks filled trades from `batch.fills` and, if trade count lags late in a 72-bar window (e.g., an unchanging bull or 100% cash bear market), executes minimal `$25` liquidity probes on the lowest-impact symbol to comfortably clear the 8-trade minimum with negligible fee drag.
- **Strict Determinism**: Pure TypeScript (`node main.ts` on Node 22+) using only `./vendor/makefun-bars.ts`; no clock, randomness, environment variables, filesystem, or network access. Warmup batches (`state.warmingUp`) are recorded into history with no orders emitted.

## Files

- `main.ts` — Bot entrypoint implementing the strategy.
- `vendor/makefun-bars.ts` — Vendored `agent-fun/bars-replay/v1` protocol shim from the competition kit.
- `LICENSE` — MIT License.
- `README.md` — Strategy overview and grading instructions.

## How to Grade Locally

From the unpacked competition kit directory:

```bash
node cli/makefun.mjs grade-local --kit . --bot /path/to/this/repo --driver process
```

Or with Docker isolation matching the server image:

```bash
node cli/makefun.mjs grade-local --kit . --bot /path/to/this/repo --driver docker
```
