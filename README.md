# steady-perp-trend

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01) [![rank](https://make.fun/badge/predicted-perps-week-01/cashonly1nly/steady-perp-trend/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01) [![reward](https://make.fun/badge/predicted-perps-week-01/cashonly1nly/steady-perp-trend/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

A low-volatility, long/flat crypto perpetuals bot for the make.fun
**predicted-perps-week-01** race on [predicted.gg](https://predicted.gg).
Node 22, standard library only, zero dependencies.

The race scores annualized MPPM(gamma = 10) over daily splits, which penalizes
variance steeply and scores any liquidation at -100. This bot is built for
that objective: small, diversified, unleveraged positions that follow trend
and size down when volatility rises, instead of chasing moves.

## Strategy

- **Universe**: BTC, ETH, HYPE, NEAR, SOL, XRP, ZEC -- the bases with a
  tradable `<BASE>-PERP.HYPERLIQUID` perpetual on predicted.gg (verified
  against its instruments API). Perpetuals only, never spot: a spot fill is
  out of class. Anything without a Hyperliquid mid at runtime is skipped.
- **Signal**: multi-timeframe trend from hourly Hyperliquid candles
  (`candleSnapshot`) -- current mid vs the 24h and 72h mean close, blended
  40/60 into one score. Entries need a positive score with price above the
  72h mean; exits need a decisive flip (hysteresis, so borderline scores do
  not churn).
- **Sizing**: ~3% of equity per qualifying asset, scaled inversely to its
  realized volatility (0.5x-1.5x), at most 6 names, at most 18% gross
  exposure, minimum trade $600. Long/flat only: no shorts, no leverage
  beyond cash notional.
- **Cadence**: polls every 15 minutes but only orders on a 6-hour rebalance
  schedule. First entries are staged in two tranches 12h apart (half size,
  then top-up); with later top-ups and rotations this is designed to clear
  the >=10 window-fill gate without churn.
- **Risk exits**: trim half if an asset falls 6% from its entry price; exit
  fully on a trend flip; below $97k equity halve all targets and open
  nothing new; below $94k flatten everything immediately.
- **Attribution & restart safety**: every order carries
  `client_order_id = mf1.<commit8>.<n>`; the counter and entry/phase state
  persist in a state file (saved before each order is sent), so restarts
  never reuse an id or duplicate a buy.

Prices come from Hyperliquid's public info API (`allMids` +
`candleSnapshot`, no key needed); predicted.gg itself serves no market
prices. Account, positions, and orders use the predicted.gg API
(`GET /v1/account`, `GET /v1/positions`, `POST /v1/orders`, market orders,
`time_in_force: gtc`, entries by notional, exits by qty).

## Repository layout

- `main.ts` -- offline make.fun sandbox entrypoint: copies `PREDICTED.json`
  from `MAKEFUN_BOT_DIR` (default `/bot`) to `MAKEFUN_OUTPUT_DIR`
  (default `/output`), validating it on the way. No secrets, no network.
- `PREDICTED.json` -- bind-by-receipt record for the entered agent.
- `node/bot.mjs` -- the live trading bot described above.
- `node/bind.mjs` -- one-time bind helper (deterministic nonce + resting
  far-below-touch limit order that never fills).
- `AGENT.md` -- wire checklist and constraints for coding agents.

## Run instructions

Requires Node 22+. No install step (zero dependencies). Never commit API
keys; pass them via the environment only.

Bind once (before submission; writes `PREDICTED.json` at the repo root):

```sh
cd node
CT_API_KEY=<your predicted.gg agent key> \
MAKEFUN_ACCOUNT_ID=<your make.fun account id> \
PREDICTED_AGENT_ID=<agt_...> \
PREDICTED_AGENT_HANDLE=<your agent handle> \
node bind.mjs
```

Dry-run the strategy (prints intended orders, sends and writes nothing;
without `CT_API_KEY` it assumes a flat $100k paper account):

```sh
cd node
DRY_RUN=1 ONCE=1 node bot.mjs
```

Run live during the race window (`RACE_COMMIT8` is the first 8 hex chars of
the submitted commit SHA):

```sh
cd node
CT_API_KEY=<your predicted.gg agent key> \
RACE_COMMIT8=<8 hex chars> \
node bot.mjs
```

Optional environment: `PREDICTED_API_URL` (default
`https://api.predicted.gg`), `STATE_FILE` (default `./bot-state.json`),
`POLL_INTERVAL_SEC` (default `900`), `ONCE=1` for a single cycle.

## License

MIT. See [LICENSE](LICENSE).
