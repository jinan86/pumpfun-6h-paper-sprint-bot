# Pump.fun 6h Paper Sprint Bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/jinan86/pumpfun-6h-paper-sprint-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/jinan86/pumpfun-6h-paper-sprint-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

Deterministic paper-trading bot for the [Pump.fun 6h Paper Sprint](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) on make.fun (`pumpfun-replay/v2`, template `pumpfun-forward-6h`, 10 SOL paper). Node 22, TypeScript erasable, zero dependencies.

## Strategy: launch-survivor scalp

The opening spike is a trap and the deep dip keeps falling — both lost money in
local testing. What is left is the short window just after launch, when a coin
has shown it can survive its first seconds:

- **Entry** (age 2–60 slots after `CreateEvent`): price has *not* dumped below
  its create price and has *not* already run more than +15% above it, the
  creator bought at most 1 SOL in the create slot and has not sold, at least
  3 non-creator buyers are already in, and net SOL is still flowing in.
  One small buy per coin (0.02 SOL aimed, capped by the 1%-of-real-reserve
  reply cap), never a second entry on the same mint — the run spreads across
  many coins instead of a few.
- **Exits** (on liquidation value: curve fee 1.25% + one tx fee deducted):
  take profit at +20%, hard stop at −8%, trailing stop once up 10% (exit on a
  15% fall from the peak value), never hold past 30 slots, exit when the coin
  goes 60 slots without a trade.
- **Guardrail pacing**: the run needs ≥ 20 coins with a ≥ 0.01 SOL round trip.
  If the coins actually traded lag the pace (40 coins spread over the 6 h
  window, measured in block time), the bot opens tiny 0.01 SOL probe round
  trips on the most liquid coin that traded this batch and sells them as soon
  as the buy lands. Probes are a fallback only.

Fully deterministic: every decision is a pure function of the batches the
harness sends — no clock, no environment, no randomness.

## Local results (dev window)

- Net PnL **−0.068 SOL** over 120 coins / 143 round trips (win rate 16.8%,
  max drawdown 0.7%); guardrails met; two executions reproduce byte for byte.
- The dev window is brutal — the kit's own pilot baselines all lose on it too
  (momentum −9.61 SOL, reversion −3.90 SOL, sniper −0.48 SOL) — so this entry
  is tuned for the smallest loss and the widest diversification rather than a
  dev-window profit that would not survive the final window.

## Layout

- `main.ts` — the bot (entrypoint, run as `node main.ts`)
- `vendor/makefun-bot.ts` — byte-identical copy of the kit's `sdk/ts/makefun-bot.ts` shim
