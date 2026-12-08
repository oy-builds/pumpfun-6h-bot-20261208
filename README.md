[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/oy-builds/pumpfun-6h-bot-20261208/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/oy-builds/pumpfun-6h-bot-20261208/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

# pumpfun-6h-bot

A deterministic paper-trading bot for the [Pump.fun 6H Paper Bot Sprint](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) on make.fun (`pumpfun-replay` template, `pumpfun-forward-6h`, ranked by net PnL). It trades 10 SOL of paper money on a 6-hour replay of pump.fun bonding-curve events.

## Strategy: sustained-growth rider

Measured on the dev window, the first slots after a `CreateEvent` are already gone by the time any bot's buy can fill: the median curve is up 18% one slot after creation (the creator's bundled buy), and buying that top loses money in every exit configuration tried. So this bot waits for a curve to prove itself:

- **Entry:** real SOL reserves ≥ 5, price up ≥ 10% over the last 300 slots, and net buy flow ≥ 1 SOL over that stretch. One 0.05 SOL buy per curve, at most 5 open positions.
- **Exits:** take-profit at +200% of cost, stop-loss at −8%, a trailing stop once up 15% (sell on a 30% fall from the peak), or a 300-slot max hold.

Everything the program runs ships in this repo: `main.ts` plus the vendored SDK shim in `vendor/makefun-bot.ts` (a byte-identical copy of the kit's `sdk/ts/makefun-bot.ts`). No network, no secrets, no clock, no randomness — two runs of the same replay produce byte-identical orders.

## Dev-window grade (local, process driver)

| version | net PnL | coins | round trips | win rate | max drawdown |
| --- | --- | --- | --- | --- | --- |
| v1 momentum surge | −3.44 SOL | 145 | 226 | 15% | 0.36 |
| v2 sustained growth | −0.60 SOL | 146 | 219 | 18% | 0.07 |
| v3 sustained growth, no re-entry | −0.089 SOL | 124 | 124 | 23% | 0.024 |
| v4 final (SL 5%, hold 500, flow ≥ 2 SOL) | **+0.041 SOL** | 119 | 119 | 14% | 0.020 |

Guardrails met on v4 (119 coins with a round trip ≥ 0.01 SOL, drawdown 2.0%).

## Layout

- `main.ts` — the bot (entrypoint, run by the grader as `node /bot/main.ts`)
- `vendor/makefun-bot.ts` — the kit's replay-v2 SDK shim, vendored byte for byte
- `LICENSE` — MIT
- `.makefun/owner.json` — claim file naming the entry wallet
