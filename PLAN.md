# predicted-predictions-week-01 — Strategy & Constraints

## Hard Constraints
- Deadline: Sat, Jan 2, 2027, 23:47 UTC (Sun, Jan 3, 2027, 06:47 WIB)
- Fresh agent (Genesis Lock): created after opening, `pre_window_fills == 0`
- Profile: logical display name + custom avatar (PNG/JPEG/WebP, non-default)
- Asset class purity: prediction market contracts only (`out_of_class_fills == 0`)
- Activity: `window_fills >= 10` and `>= 80%` accepted orders tagged `mf1.<commit8>.<n>`
- Bind file: `PREDICTED.json` at repo root with deterministic `mf1:<base32>` resting bind order + signed receipt
- Entrypoint: `main.ts` / `main.mjs` copies `PREDICTED.json` to `/output/PREDICTED.json` (offline, `env_secrets: false`)
- Secrets: NEVER commit API keys to GitHub

## Scoring & Strategy (Top 1–5 Target)
- Metric: Annualized `MPPM(gamma = 10)` across 8 UTC calendar-day splits (365 periods/year)
- Tie-breakers: lower `max_drawdown`, then earlier receipt
- Core edge:
  1. **Sum-to-1 Arbitrage**: Execute when `ask(YES) + ask(NO) < 0.99` (or equivalent mispricing).
  2. **Micro-Market Making (Spread Capture)**: Quote both sides with inventory skew on mid-liquidity markets with spread >= 3–5 ticks.
  3. **Daily Circuit Breaker (UTC)**: Stop opening new positions if daily PnL <= `-1.5%` to `-2.0%`. Cut sizing by 50% if daily profit >= `+4%`.
