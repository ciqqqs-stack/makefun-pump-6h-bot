[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/ciqqqs-stack/makefun-pump-6h-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/ciqqqs-stack/makefun-pump-6h-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

# Pump.fun 6H Paper Bot — honest-launch sniper

A paper trading bot for the pump.fun bonding-curve replay (`agent-fun/replay/v2`).
It only buys launches that look honest, sizes up to the 1%-of-real-reserve cap,
and gets out fast.

## Strategy

Most launches are instant dumps: buying every coin loses. This bot only buys a
coin when, within its first 5 slots, it already holds ≥ 4 SOL of real reserve,
its creator put ≥ 0.02 SOL of their own money in at launch, and 3–9 distinct
non-creator wallets bought in (too few = no interest, too many = a bundled
launch about to dump). It never buys a coin whose creator has sold.

- **Entry:** up to 0.3 SOL, capped at 1% of the real SOL reserve per reply.
- **Add:** one more tranche of up to 0.3 SOL once the launch has shown it is
  not an instant dump (price at or above the first buy, still net buying).
- **Exits:** +15% take-profit, −15% stop, 60-slot time limit, out at once when
  the creator sells. A coin is traded once, never re-entered.

## Local results (dev window, offline simulator)

- Net PnL **+0.48 SOL** (mean over four failed-tx draws; worst draw +0.43)
- 153 coins traded, 44 winners (29%), max drawdown 2.2%
- Positive in 3 of the 4 six-hour slices of the window (the fourth is ≈ breakeven),
  29–57 coins per slice — comfortably above the 20-coin guardrail

For comparison, on the same window: hold-cash scores 0 SOL and the
equal-weight baseline scores −0.019 SOL (and neither meets the 20-coin
guardrail).

## Run it

```sh
node main.ts
```

`main.ts` runs as-is on Node 22.18+ (TypeScript stripped by the runtime, no
build step, no dependencies). It speaks `agent-fun/replay/v2` on stdin/stdout
via the vendored SDK shim in `vendor/makefun-bot.ts`.

## Grade it locally

From the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/pump-6h-bot --driver process
node cli/makefun.mjs grade-local --kit . --bot /path/to/pump-6h-bot --driver process --stress
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=jp78xf82&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
