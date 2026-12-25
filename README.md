# Pump Rotation — Clean Pump.fun 6H Paper Trading

[![make.fun](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/c/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/lixiong8703/pump-dec25b/rank.svg)](https://make.fun/c/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/lixiong8703/pump-dec25b/reward.svg)](https://make.fun/c/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

Entry for [make.fun](https://make.fun/c/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280).

Deterministic paper-trading bot for the pump.fun bonding-curve replay:
10 SOL, at most 5 open positions, buys capped at 1% of a coin's real
reserve per reply, ranked by net PnL with a >0 prize bar.

## Strategy

On a bonding curve, chasing a fresh trend means paying the people who
arrived first; the dev window confirms trend entries bleed at every
horizon. This bot does the opposite: it buys established coins in a
deep dip, once buy flow is already back, and banks the bounce.

- **Entries**: real reserve at least 12 SOL (still liquid, not a corpse),
  price 24–62% below its observed peak, at least 10 trades and 5 distinct
  buyers in 3 minutes, buy-volume share at least 55%, no single whale
  dominating, and the last minute already recovering at least 2% — the
  bounce has started, we are not catching the knife. Serial launchers
  (more than 6 creates by one creator) are skipped.
- **Sizing** follows dip depth, flow quality and reserve depth (about
  0.4–1.0 SOL targets), built in tranches under the 1%-of-reserve reply
  cap. Tranches add only to a confirmed bounce (+2% to +12% versus
  cost); the bot never averages down into a dip that keeps falling.
  Total exposure is capped at 62% of marked equity — the bar is beating
  cash, so full exposure buys risk without buying rank.
- **Exits**: −11% hard stop versus fee-inclusive cost, bank 60% at
  +18%, let the stub trail 28% behind its peak for a second leg (a stub
  whose bounce fails back to +2% is closed to free the slot), full take
  at +90%, plus failed-bounce, liquidity-leaving, flow-flip, stale and
  quiet-coin exits. A 20-minute cooldown and at most two entries per
  mint keep rotation honest.
- **Guardrails on a 6-hour clock**: the final window is 6 hours, so
  pacing is too. Counted-plus-in-flight round trips are aimed at 25 by
  4.5 hours; whenever the bot is behind that pace it runs small
  unconditional probes (0.025 SOL, +4% / −6% / 5-minute exits) chosen
  from every coin seen so far for exit liquidity alone — no dip filter
  stands between a behind-pace bot and a completed round trip. A slot
  is reserved for probes while behind pace, and if all five slots are
  taken the least-tail position (banked stub first) is closed to yield
  one. Entries stop at 5.5 hours and all positions are actively closed
  by 5.8 hours rather than left to the harness flatten. An equity
  drawdown brake (peak never resets until a new peak) cuts full-entry
  size at 9% / 16% / 25% drawdown, far inside the 50% guardrail;
  probes still run under the brake, because ranking below every
  compliant entry costs more than 0.025 SOL of insurance.

No clock, randomness, network or environment reads: time comes from
event timestamps, so two executions produce identical action logs.

## Layout

- `main.ts` — protocol wiring only.
- `strategy.ts` — observation, scoring, risk and execution decisions.
- `vendor/makefun-bot.ts` — the kit's replay shim, copied unchanged.

## Honest limits

The final window is unseen future chain data; nothing here is fitted to
individual dev coins, and parameters are structural choices (fee level,
position cap, reserve cap, right-tail shape), not an alpha claim. The
24-hour dev window was also cut into four 6-hour slices and graded
through the same harness: counted round-trip mints were 25–27 per slice
(bar: 20) with net PnL between −0.20 and +0.44 SOL per slice — the
guardrail pace held on every slice, the PnL sign did not. In a 6-hour
window the result will still hinge on whether one or two entered coins
run — the design only tries to be present for those, cut the rest
cheaply, and stay solvent and compliant while doing it.
