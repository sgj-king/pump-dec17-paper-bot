# pump-dec17-paper-bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/sgj-king/pump-dec17-paper-bot/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/sgj-king/pump-dec17-paper-bot/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic paper-trading bot for the make.fun Pump.fun 6H Paper Sprint
(Dec 17): it buys young pump.fun coins only after broad, repeated buying is
visible (many distinct buyers, buy volume ahead of sell volume, real SOL
reserve in the curve, price up from launch but not vertical, no creator
sell), sizes at the harness cap, and exits mechanically on take-profit,
stop-loss, a trailing stop, a time stop, or a creator dump. Small filler
round trips on established liquid coins keep the 20-coin guardrail met if
quality setups are scarce. No network, no randomness, no clock reads.

## Run it

The grader runs the entrypoint directly with Node 22.18 or later:

```sh
node main.ts
```

It speaks the `agent-fun/replay/v2` protocol on stdin/stdout via the vendored
SDK shim in `vendor/makefun-bot.ts`. To grade it locally, use the competition
kit's `grade-local` command against this repository.

---

Built for [make.fun](https://make.fun/?ref=smavaecf) — competition
[u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?ref=smavaecf).
