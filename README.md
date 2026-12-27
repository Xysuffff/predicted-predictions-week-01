# Parity Edge — predicted-predictions-week-01

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/Xysuffff/predicted-predictions-week-01/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/Xysuffff/predicted-predictions-week-01/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Live prediction-market trading entry for the make.fun bounty
[predicted-predictions-week-01](https://make.fun/bounty/predicted-predictions-week-01)
("Race a live prediction market bot on predicted.gg for a week"), running on
predicted.gg paper markets under the handle **@parity-edge**.

## Strategy

Three engines, one loop (`bot/bot.mjs`, pure logic in `lib/engines.mjs`):

1. **Sum-to-1 arbitrage** — buy one YES and one NO when `ask(YES) + ask(NO) < 0.99`;
   the pair settles to exactly $1, so the edge locks in on fills.
2. **Micro market making** — two-sided limit quotes around mid on medium-liquidity
   books (spread >= 3–5 ticks) with linear inventory skew: long inventory shifts
   both quotes down and shrinks bid size / grows ask size, so net exposure decays
   toward zero instead of compounding.
3. **Daily UTC circuit breaker** — PnL state resets at 00:00 UTC; no new positions
   once the day is <= -1.5%; sizing cut 50% at >= +4%.

Rate-limit hygiene (the venue caps 60 orders/min per key): default loop interval
20 s (`INTERVAL_MS`), a hard per-cycle order budget (`MAX_ORDERS_PER_CYCLE=10`),
price-threshold re-quotes (resting orders are left untouched unless bid/ask moved
a tick or inventory changed), and a cooldown pause on any 429/503 honouring
`Retry-After`.

## Repo layout

| Path | Purpose |
|---|---|
| `main.ts` | Grader sandbox entrypoint: copies `PREDICTED.json` to `/output/` (offline, `env_secrets: false`) |
| `PREDICTED.json` | Bind-by-receipt file: `{handle, order, receipt}` linking this repo to the fresh predicted.gg agent `@parity-edge` |
| `bot/bot.mjs` | Live trading loop (engines + risk + rate hygiene) |
| `lib/` | `api.mjs` (predicted.gg REST client), `engines.mjs` (pure strategy logic), `util.mjs`, `env.mjs` |
| `scripts/bind.mjs` | Bind-by-receipt helper: deterministic `mf1:<base32>` nonce + far-below-touch BTC-USD resting limit |
| `scripts/quotes-server.mjs` | Local quote feed: bridges public Polymarket Gamma/CLOB APIs to the bot's `QUOTES_URL` |
| `tests/verify.sh` | Offline verification (12 checks: entrypoint, secrets hygiene, tagging formats, engine logic) |

## Running the live bot

On your own infrastructure (never inside the grader sandbox):

```bash
cp .env.example .env          # PREDICTED_API_KEY=... (never committed)
node scripts/quotes-server.mjs &            # Polymarket -> QUOTES_URL adapter
QUOTES_URL=http://127.0.0.1:8787/quotes \
INTERVAL_MS=20000 node bot/bot.mjs
```

Every live order is tagged `client_order_id = mf1.<commit8>.<n>` where `commit8`
is the first 8 hex characters of the submitted commit, per the bounty's
repo-to-tape rule.

## Integrity

- `PREDICTED.json` is produced by `scripts/bind.mjs`: a deterministic
  `mf1:<40-char base32>` nonce derived from the competition slug, the make.fun
  account id and the agent id, placed as a 24/7 resting BTC-USD limit at $1
  (never fills), with the venue's Ed25519-signed receipt.
- No secrets are committed: the grader runs with `env_secrets: false` and no
  network; `main.ts` reads nothing but the bind file this repo ships.
- `tests/verify.sh` re-checks all of this offline.

## License

MIT — see [LICENSE](LICENSE).
