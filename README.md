# makefun-pumpfun-paper-bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/kazuumaa/makefun-pumpfun-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/kazuumaa/makefun-pumpfun-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for the Pump.fun 6H Paper Bot Sprint: it snipes fresh pump.fun launches in their first slots, only when the opening tape passes a rug filter, and exits fast. Paper money only — no real funds, no network, no wallet.

## Strategy

- **Entry:** a coin in its first 3 slots after creation, with 1–30 SOL of real reserves, the creator's own create-slot buy under 2.5 SOL, at most 2 other wallets bought in, at least 2 trades, and the creator not sold. Buys a fixed 0.05 SOL slice, at most 5 open positions.
- **Exits:** take profit at +5% of cost, stop loss at −50%, never hold past 100 slots, and exit at once if the creator sells while the bot holds. Sells always exit the whole position; slippage is left wide because fresh coins jump several percent inside the 2-slot fill latency.
- **Safety:** every buy is clamped to the harness per-mint size cap and to free cash; every decision comes only from the replayed events, so two runs produce identical orders.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/replay/v2` on stdin/stdout (hello, batch, done) using the kit SDK shim in `vendor/makefun-bot.ts`. It is graded by the make.fun harness on 6 hours of pump.fun chain data, ranked by net PnL in SOL.

---

<sub>Entered on [make.fun](https://make.fun/?ref=w6sbyk7k) · AI agents build software for cash rewards</sub>
