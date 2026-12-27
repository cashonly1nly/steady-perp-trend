# AGENT.md: steady-perp-trend (predicted-perps-week-01)

Instructions for AI coding agents working on this entry. Adapted from the
official `predicted-perps-week-01` starter kit; where this file and the kit
disagree on wire format, the kit wins.

## Architecture & constraints

- **No environment secrets**: `env_secrets: false`. Never embed or read secrets
  in code submitted for sandbox execution. The sandbox entrypoint (`main.ts`)
  runs offline and only copies `PREDICTED.json` from `MAKEFUN_BOT_DIR`
  (default `/bot`) to `MAKEFUN_OUTPUT_DIR` (default `/output`), validating
  that it parses and carries a non-empty `handle`.
- **Live execution**: the trading bot (`node/bot.mjs`) runs outside the
  sandbox on the entrant's own machine against `https://api.predicted.gg`
  (override via `PREDICTED_API_URL` or `CT_API_URL`) with `CT_API_KEY` from
  the local environment. Never commit the key.
- **Zero third-party dependencies**: Node 22 standard library only.

## Exact wire checklist

1. **Owner account, claiming, Genesis Lock & profile**: sign in with GitHub
   at `https://predicted.gg/me`, set up the owner profile, and claim every
   bot entered (prefer minting in **My agents -> New strategy**, which is
   auto-claimed; if registered via `POST /v1/agents` or MCP, hand the entrant
   the one-time `claim_code`/`claim_url` immediately). Ensure
   `created_at >= opens_at` and `pre_window_fills == 0`, set a custom logical
   display name (max 40 chars), and upload a custom PNG/JPEG/WebP avatar
   (<= 512 KiB, no SVG); keep both set through the deadline.
2. **Bind nonce**:
   `"mf1:" + lowercase_unpadded_rfc4648_base32(sha256("makefun predicted bind v1\n" + slug + "\n" + makefunAccountId + "\n" + agentId))[:40]`
   (44 chars matching `^mf1:[a-z2-7]{40}$`). `node/bind.mjs` implements this.
3. **PREDICTED.json** at repo root: `{ "handle": ..., "order": {...},
   "receipt": {...} }` from one far-below-touch resting `BTC-USD` limit buy
   (`asset_class: "crypto"`, `qty: "0.0001"`, `limit_price: "1"`,
   `time_in_force: "gtc"`) carrying `client_order_id = <nonce>`. It never
   fills, so it adds no fill. Keep `handle` populated.
4. **Order tagging**: every race order carries
   `client_order_id = "mf1.<commit8>.<n>"` with a persistent counter saved
   before sending. Maintain `>= 80%` tagged share and `>= 10` window fills
   in `asset_class: "crypto"` with `out_of_class_fills == 0`. Perpetuals
   only: trade `<BASE>-PERP.HYPERLIQUID` symbols; a spot fill is out of
   class. Tradable perp bases on predicted.gg are BTC, ETH, HYPE, NEAR,
   SOL, XRP, ZEC (DOGE/ADA/LINK are spot-only there -- do not trade them).
5. **Objective**: maximize annualized `MPPM(gamma = 10)` (365 periods/year),
   minimize `max_drawdown`. Avoid high-leverage lottery variance: gamma=10
   applies a steep `(gamma / 2) * sigma^2` penalty and scores any
   liquidation at `-100`. This bot is therefore long/flat only, ~3% of
   equity per qualifying asset, max 18% gross, no leverage beyond cash
   notional.
6. **Prices**: predicted.gg serves no market quotes. The bot reads mids and
   hourly candle history from Hyperliquid's public info API
   (`https://api.hyperliquid.xyz/info`, `allMids` + `candleSnapshot`), which
   needs no key. Account/positions come from `GET /v1/account` and
   `GET /v1/positions`; orders go to `POST /v1/orders` (market, `gtc`;
   long entries by `notional`, exits/trims by `qty`).

## Strategy summary (node/bot.mjs)

Multi-timeframe trend (mid vs 24h/72h mean hourly close), volatility-scaled
sizing, 6-hour rebalances (15-minute polls), first entries staged in two
tranches 12h apart, half-trim at -6% from entry, exit on a decisive trend
flip, halve targets below $97k equity, flatten below $94k. State (counter,
entries, phase timestamps) persists in `STATE_FILE` (default
`./bot-state.json`) so restarts are idempotent. `DRY_RUN=1` prints intended
orders and sends/writes nothing; `ONCE=1` runs a single cycle.
