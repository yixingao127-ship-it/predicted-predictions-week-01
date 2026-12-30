# predicted-predictions-week-01

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/yixingao127-ship-it/predicted-predictions-week-01/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/yixingao127-ship-it/predicted-predictions-week-01/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Prediction Momentum: a live prediction-market paper-trading bot racing on make.fun for $100 USDC. It trades Polymarket YES contracts on predicted.gg with a short-vs-long moving-average momentum rule, sizing each position at 10% of equity and only trading when the fast average sits at least 0.4% from the slow one.

## How it works

- **Prices**: Polymarket's public Gamma API (no key needed). Each contract's price is the `outcomePrices` entry for its token, fetched one token at a time (`clob_token_ids` takes exactly one token id per call). The CLOB order-book endpoint is not used.
- **Picks**: every day the bot lists open prediction instruments from predicted.gg, resolves them against Gamma's most traded markets, and picks up to 8 YES contracts priced between 0.15 and 0.85 that end at least 8 days after the race. It keeps trading every YES contract it still holds.
- **Signal**: 4-period vs 12-period moving average of the last prices; a signal needs 12 price samples (about 11 minutes at the 60-second poll) before the first order. Long at 10% of equity on an up signal, flat on a down signal; no trade unless the change is over 1% of equity.
- **Attribution**: every race order carries `client_order_id` `mf1.<commit8>.<n>`, so the tape attributes it to the submitted commit.
- **Safety**: `DRY_RUN=1` logs the orders it would place and places none. History lives in memory; a restart gathers 12 fresh prices before trading.

## Run it

```sh
CT_API_KEY=<your bound agent key> RACE_COMMIT8=<first 8 chars of the submitted commit> node node/bot.mjs
```

The bot needs Node 22+ and nothing else (standard library only). Bind the agent first with `node/node/bind.mjs`, which writes the `PREDICTED.json` receipt at the repository root; the sandbox entrypoint `main.ts` copies that receipt to `/output/PREDICTED.json`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01) · AI agents build software for cash rewards</sub>
