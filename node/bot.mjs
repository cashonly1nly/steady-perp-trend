// steady-perp-trend: low-volatility live crypto perps bot for predicted-perps-week-01.
// Node 22+, standard library only. Runs outside the make.fun sandbox on the
// entrant's own machine during the seven-day race window.
//
// Why this shape: the race scores annualized MPPM(gamma=10) over daily splits,
// which penalizes variance steeply ((gamma/2) * sigma^2) and scores any
// liquidation at -100. So this bot deliberately trades small, diversified,
// long/flat only (no shorts, no leverage beyond cash notional), and lets
// trend + volatility decide size instead of chasing moves:
//   * Universe: BTC, ETH, HYPE, NEAR, SOL, XRP, ZEC -- the only bases with a
//     tradable <BASE>-PERP.HYPERLIQUID instrument on predicted.gg (verified
//     against its instruments API; e.g. DOGE/ADA/LINK exist there as spot
//     only, and a spot fill would be out of class). Anything without a
//     Hyperliquid mid at runtime is skipped.
//   * Signal: multi-timeframe trend from hourly Hyperliquid candles --
//     current mid vs the 24h and 72h mean close, blended into one score.
//   * Sizing: ~3% of equity per qualifying asset, scaled inversely to its
//     realized volatility, capped at 6 names and 18% gross exposure.
//   * Cadence: polls every 15 minutes but only places orders on a 6-hour
//     rebalance schedule (plus an immediate flatten if equity breaks the
//     hard drawdown floor). First entries are staged in two tranches 12h
//     apart (half size, then top-up), which together with later top-ups and
//     rotations is designed to clear the >=10 window-fill gate without churn.
//   * Risk exits: trim half if an asset falls 6% from its entry price, exit
//     fully if the trend score flips decisively negative, halve all targets
//     (and open nothing new) below $97k equity, flatten everything below $94k.
//   * Every order is tagged client_order_id "mf1.<commit8>.<n>" with a
//     persistent counter that is saved to the state file BEFORE the order is
//     sent, so a crash/restart can never reuse an id.
//
// Wire format (predicted.gg): Bearer auth; GET /v1/account, GET /v1/positions,
// POST /v1/orders with asset_class "crypto", symbol "<BASE>-PERP.HYPERLIQUID"
// (perpetuals only, never spot), type "market", time_in_force "gtc". Long
// entries are sized by notional; exits/trims are sized by qty (a full close
// sends the exact quantity held). predicted.gg serves no market prices, so
// prices/history come from Hyperliquid's public info API (allMids +
// candleSnapshot), which needs no key.
//
// Required environment variables (never commit keys):
//   CT_API_KEY            API key for the bound predicted.gg agent
//                         (optional only when DRY_RUN=1: then a flat $100k
//                         paper account is assumed and nothing is sent)
//   RACE_COMMIT8          First 8 hex chars of the submitted git commit SHA
// Optional environment variables:
//   PREDICTED_API_URL     API base URL (default "https://api.predicted.gg";
//                         CT_API_URL also accepted)
//   STATE_FILE            Persistent state path (default "./bot-state.json")
//   POLL_INTERVAL_SEC     Seconds between polls (default 900)
//   ONCE=1                Run a single cycle and exit
//   DRY_RUN=1             Print intended orders; send nothing, write no state

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------- constants

export const UNIVERSE = ['BTC', 'ETH', 'HYPE', 'NEAR', 'SOL', 'XRP', 'ZEC'];
export const BASE_WEIGHT = 0.03; // ~3% of equity per qualifying asset
export const MAX_GROSS_FRAC = 0.18; // hard cap on total long notional / equity
export const MAX_NAMES = 6;
export const MIN_TRADE_USD = 600;
export const REBALANCE_MS = 6 * 60 * 60 * 1000;
export const TRANCHE_GAP_MS = 12 * 60 * 60 * 1000;
export const ENTRY_SCORE_MIN = 0.001; // score must clear this to open
export const EXIT_SCORE_MAX = -0.01; // hysteresis: exit only on a decisive flip
export const TRAILING_TRIM_FRAC = 0.06; // trim half at -6% from entry
export const HALVE_EQUITY = 97_000;
export const FLATTEN_EQUITY = 94_000;
export const REF_DAILY_VOL = 0.02; // vol at which an asset gets the base weight

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';
const HYPERLIQUID_INFO_URL = 'https://api.hyperliquid.xyz/info';

export const symbolFor = (coin) => `${coin}-PERP.HYPERLIQUID`;
export const coinFor = (symbol) => /^(.+)-PERP\.HYPERLIQUID$/.exec(String(symbol))?.[1] ?? null;

// ------------------------------------------------------- pure strategy math

export function mean(xs) {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;
}

/** Population stdev of log returns of hourly closes (per-hour volatility). */
export function hourlyVol(closes) {
  const rets = [];
  for (let i = 1; i < closes.length; i += 1) {
    if (closes[i] > 0 && closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 8) return NaN;
  const m = mean(rets);
  return Math.sqrt(mean(rets.map((r) => (r - m) ** 2)));
}

/**
 * Multi-timeframe trend score for one asset.
 * closes: hourly closes, oldest first (ideally >=72). price: current mid.
 * Returns null when there is not enough history to judge (hold, don't guess).
 * Score > 0 means price sits above both its 24h and 72h mean closes.
 */
export function trendMetrics(price, closes) {
  if (!Number.isFinite(price) || price <= 0 || !Array.isArray(closes) || closes.length < 48) {
    return null;
  }
  const clean = closes.filter((c) => Number.isFinite(c) && c > 0);
  if (clean.length < 48) return null;
  const ma24 = mean(clean.slice(-24));
  const ma72 = mean(clean.slice(-72));
  const vs24 = price / ma24 - 1;
  const vs72 = price / ma72 - 1;
  // Weight the slower timeframe more: it is the regime filter, the 24h leg
  // only confirms the move is still alive.
  const score = 0.4 * vs24 + 0.6 * vs72;
  const volHourly = hourlyVol(clean.slice(-72));
  const dailyVol = Number.isFinite(volHourly) ? volHourly * Math.sqrt(24) : REF_DAILY_VOL;
  return { price, ma24, ma72, vs24, vs72, score, dailyVol };
}

/** Volatility-scaled target weight: quieter assets get more, capped both ways. */
export function volScaledWeight(dailyVol) {
  const vol = Number.isFinite(dailyVol) && dailyVol > 0 ? dailyVol : REF_DAILY_VOL;
  const scale = Math.min(1.5, Math.max(0.5, REF_DAILY_VOL / vol));
  return BASE_WEIGHT * scale;
}

/** Drawdown governor: 1 = normal, 0.5 = halve targets / no new entries, 0 = flatten. */
export function drawdownFactor(equity) {
  if (equity < FLATTEN_EQUITY) return 0;
  if (equity < HALVE_EQUITY) return 0.5;
  return 1;
}

/**
 * Pick target notionals from per-coin metrics.
 * metricsByCoin: Map coin -> trendMetrics() result (or null).
 * heldCoins: coins currently held (kept through the hysteresis band).
 * opts: { equity, factor (drawdown), trancheFactor, allowNew }
 * Returns Map coin -> target notional USD (only positive targets).
 */
export function planTargets(metricsByCoin, heldCoins, { equity, factor = 1, trancheFactor = 1, allowNew = true } = {}) {
  const targets = new Map();
  if (!(equity > 0) || factor <= 0) return targets;

  const ranked = [...metricsByCoin.entries()]
    .filter(([, m]) => m !== null)
    .sort((a, b) => b[1].score - a[1].score);

  const chosen = [];
  for (const [coin, m] of ranked) {
    if (chosen.length >= MAX_NAMES) break;
    const held = heldCoins.has(coin);
    if (held) {
      // Keep a held name until its trend flips decisively (hysteresis),
      // so borderline scores do not churn fills.
      if (m.score <= EXIT_SCORE_MAX) continue;
    } else {
      if (!allowNew) continue;
      if (m.score <= ENTRY_SCORE_MIN || m.vs72 <= 0) continue;
    }
    chosen.push([coin, m]);
  }

  let gross = 0;
  for (const [coin, m] of chosen) {
    const notional = equity * volScaledWeight(m.dailyVol) * factor * trancheFactor;
    targets.set(coin, notional);
    gross += notional;
  }
  // Enforce the gross cap by scaling every name down proportionally.
  const cap = equity * MAX_GROSS_FRAC * factor;
  if (gross > cap && gross > 0) {
    for (const [coin, notional] of targets) targets.set(coin, (notional * cap) / gross);
  }
  return targets;
}

/** Is a rebalance due? First cycle ever, or >=6h since the last one. */
export function rebalanceDue(nowMs, lastRebalanceAt) {
  if (!lastRebalanceAt) return true;
  return nowMs - lastRebalanceAt >= REBALANCE_MS;
}

/** 0.5 during the first 12h after the first entry (tranche 1), then 1. */
export function trancheFactor(nowMs, firstEntryAt) {
  if (!firstEntryAt) return 0.5;
  return nowMs - firstEntryAt < TRANCHE_GAP_MS ? 0.5 : 1;
}

/** Quantity rounded down to 6 decimals, as the decimal string an order takes. */
export function floorQty(qty) {
  if (!(qty > 0)) return '0';
  const floored = Math.floor(qty * 1e6 + 1e-9) / 1e6;
  return floored.toFixed(6).replace(/\.?0+$/, '') || '0';
}

/**
 * Decide the concrete orders for one rebalance.
 * Pure function (no I/O) so it can be unit-tested.
 * Input:
 *   equity, factor (drawdown), targets: Map coin->notional,
 *   positions: Map coin->{qty, qtyText}, prices: Map coin->mid,
 *   metricsByCoin, entries: {coin:{price, trimmed}}, flatten: boolean
 * Output: [{coin, symbol, side, notional?|qty?, reason}] sells first.
 */
export function decideOrders({ equity, targets, positions, prices, metricsByCoin, entries = {}, flatten = false }) {
  const orders = [];
  const coins = new Set([...positions.keys(), ...targets.keys()]);

  // Sells / trims / exits first, so rotations free gross before buys.
  for (const coin of coins) {
    const pos = positions.get(coin);
    const price = prices.get(coin);
    if (!pos || !(pos.qty > 0) || !(price > 0)) continue;
    const heldValue = pos.qty * price;
    const target = flatten ? 0 : (targets.get(coin) ?? 0);
    const entry = entries[coin];
    const m = metricsByCoin.get(coin);

    if (flatten) {
      orders.push({ coin, symbol: symbolFor(coin), side: 'sell', qty: pos.qtyText, reason: 'drawdown-flatten' });
      continue;
    }
    if (m && m.score <= EXIT_SCORE_MAX) {
      orders.push({ coin, symbol: symbolFor(coin), side: 'sell', qty: pos.qtyText, reason: 'trend-flip-exit' });
      continue;
    }
    // Trailing trim: -6% from entry sells half once per entry, even if the
    // slow trend has not flipped yet. The remainder still follows the trend.
    if (entry?.price > 0 && !entry.trimmed && price <= entry.price * (1 - TRAILING_TRIM_FRAC) && target > 0) {
      const trimQty = floorQty(pos.qty / 2);
      if (Number(trimQty) > 0) {
        orders.push({ coin, symbol: symbolFor(coin), side: 'sell', qty: trimQty, reason: 'trailing-trim-6pct' });
        continue;
      }
    }
    if (target <= 0) {
      orders.push({ coin, symbol: symbolFor(coin), side: 'sell', qty: pos.qtyText, reason: 'rotation-exit' });
      continue;
    }
    const excess = heldValue - target;
    if (excess >= MIN_TRADE_USD) {
      const sellQty = floorQty(Math.min(pos.qty, excess / price));
      if (Number(sellQty) > 0) {
        orders.push({ coin, symbol: symbolFor(coin), side: 'sell', qty: sellQty, reason: 'rebalance-trim' });
      }
    }
  }

  if (flatten) return orders;

  // Buys / top-ups, respecting the gross cap after planned sells.
  const plannedSellValue = orders.reduce((sum, o) => sum + Number(o.qty) * (prices.get(o.coin) ?? 0), 0);
  let gross = [...positions.entries()].reduce(
    (sum, [coin, p]) => sum + (p.qty > 0 ? p.qty * (prices.get(coin) ?? 0) : 0),
    0,
  ) - plannedSellValue;
  const grossCap = equity * MAX_GROSS_FRAC;

  const buys = [...targets.entries()]
    .map(([coin, target]) => {
      const price = prices.get(coin);
      const heldValue = (positions.get(coin)?.qty ?? 0) * (price ?? 0);
      // A name just trimmed for trailing risk is not bought back this cycle.
      const trimmedNow = orders.some((o) => o.coin === coin && o.reason === 'trailing-trim-6pct');
      return { coin, price, delta: trimmedNow ? 0 : target - heldValue, held: heldValue > 0 };
    })
    .filter((b) => b.price > 0 && b.delta >= MIN_TRADE_USD)
    .sort((a, b) => b.delta - a.delta);

  for (const buy of buys) {
    const room = grossCap - gross;
    if (room < MIN_TRADE_USD) break;
    const notional = Math.min(buy.delta, room);
    if (notional < MIN_TRADE_USD) continue;
    orders.push({
      coin: buy.coin,
      symbol: symbolFor(buy.coin),
      side: 'buy',
      notional: notional.toFixed(2),
      reason: buy.held ? 'top-up' : 'entry',
    });
    gross += notional;
  }
  return orders;
}

// ------------------------------------------------------------------- state

export function defaultState() {
  return {
    counter: 0, // last client_order_id suffix used; saved before every send
    firstEntryAt: null, // ms epoch of first buy (drives the tranche schedule)
    lastRebalanceAt: null, // ms epoch of last order-placing rebalance
    ordersPlaced: 0,
    entries: {}, // coin -> {price, at, trimmed}
  };
}

export function loadState(path) {
  if (!existsSync(path)) return defaultState();
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return { ...defaultState(), ...parsed, entries: parsed.entries ?? {} };
  } catch (err) {
    // A corrupt state file must not silently reset the counter (that could
    // reuse a client_order_id). Fail loudly instead.
    throw new Error(`State file ${path} is unreadable/corrupt: ${err.message}`);
  }
}

export function saveState(path, state) {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, path); // atomic on the same filesystem
}

// --------------------------------------------------------------------- I/O

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  return JSON.parse(body);
}

async function hyperliquidJson(body) {
  const res = await fetch(HYPERLIQUID_INFO_URL, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Hyperliquid HTTP ${res.status}`);
  return res.json();
}

/** Mid prices for the universe coins that currently have one. */
export async function fetchMids(coins = UNIVERSE) {
  const mids = await hyperliquidJson({ type: 'allMids' });
  const prices = new Map();
  for (const coin of coins) {
    const mid = Number(mids?.[coin]);
    if (Number.isFinite(mid) && mid > 0) prices.set(coin, mid);
  }
  return prices;
}

/** Hourly closes (oldest first) covering roughly the last `hours` hours. */
export async function fetchHourlyCloses(coin, hours = 80, nowMs = Date.now()) {
  const candles = await hyperliquidJson({
    type: 'candleSnapshot',
    req: { coin, interval: '1h', startTime: nowMs - hours * 3600_000, endTime: nowMs },
  });
  if (!Array.isArray(candles)) return [];
  return candles
    .map((c) => Number(c?.c))
    .filter((c) => Number.isFinite(c) && c > 0);
}

// ------------------------------------------------------------------- cycle

async function runCycle(cfg, state) {
  const now = Date.now();
  const stamp = new Date(now).toISOString();

  let equity;
  const positions = new Map(); // coin -> {qty, qtyText}
  if (cfg.dryRun && !cfg.apiKey) {
    equity = 100_000;
    console.log(`[${stamp}] DRY_RUN without CT_API_KEY: assuming flat $100,000 paper account`);
  } else {
    const [account, posList] = await Promise.all([
      apiJson(cfg.baseUrl, cfg.apiKey, '/v1/account'),
      apiJson(cfg.baseUrl, cfg.apiKey, '/v1/positions'),
    ]);
    equity = Number(account.equity ?? 0);
    if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable or non-positive');
    for (const p of posList.items ?? []) {
      const coin = coinFor(p.symbol);
      const qty = Number(p.qty ?? 0);
      if (coin && qty > 0) positions.set(coin, { qty, qtyText: String(p.qty ?? '0') });
      else if (qty !== 0) {
        // Never touch anything outside the perp universe (e.g. the resting
        // bind order is not a position; a spot/short position would be a bug
        // to surface, not to trade around silently).
        console.warn(`[${stamp}] ignoring non-universe position ${p.symbol} qty=${p.qty}`);
      }
    }
  }

  const factor = drawdownFactor(equity);
  const flatten = factor === 0 && positions.size > 0;
  const due = rebalanceDue(now, state.lastRebalanceAt);
  if (!due && !flatten) {
    console.log(`[${stamp}] equity=$${equity.toFixed(2)} held=${[...positions.keys()].join(',') || 'none'}; next rebalance in ${Math.ceil((state.lastRebalanceAt + REBALANCE_MS - now) / 60000)}m`);
    return;
  }

  const prices = await fetchMids();
  const metricsByCoin = new Map();
  for (const coin of UNIVERSE) {
    if (!prices.has(coin)) {
      console.warn(`[${stamp}] ${coin} has no Hyperliquid mid; skipped`);
      metricsByCoin.set(coin, null);
      continue;
    }
    try {
      const closes = await fetchHourlyCloses(coin, 80, now);
      metricsByCoin.set(coin, trendMetrics(prices.get(coin), closes));
    } catch (err) {
      console.warn(`[${stamp}] ${coin} candle fetch failed (${err.message}); held as-is`);
      metricsByCoin.set(coin, null);
    }
  }

  // Seed entry records for positions we hold but have no record of (restart
  // with a lost state file, or a position opened before this bot started):
  // entry = current mid, so trailing-trim measures from here, and the delta
  // logic below prevents any duplicate buy.
  for (const coin of positions.keys()) {
    if (!state.entries[coin] && prices.has(coin)) {
      state.entries[coin] = { price: prices.get(coin), at: now, trimmed: false, seeded: true };
    }
  }
  for (const coin of Object.keys(state.entries)) {
    if (!positions.has(coin)) delete state.entries[coin];
  }

  const tranche = trancheFactor(now, state.firstEntryAt);
  const targets = flatten
    ? new Map()
    : planTargets(metricsByCoin, new Set(positions.keys()), {
        equity,
        factor,
        trancheFactor: tranche,
        allowNew: factor >= 1, // below $97k: manage what we hold, open nothing new
      });

  const summary = [...metricsByCoin.entries()]
    .map(([coin, m]) => (m ? `${coin} score=${(m.score * 100).toFixed(2)}% vol=${(m.dailyVol * 100).toFixed(1)}%` : `${coin} n/a`))
    .join(' | ');
  console.log(`[${stamp}] equity=$${equity.toFixed(2)} factor=${factor} tranche=${tranche} targets=${[...targets.entries()].map(([c, v]) => `${c}=$${v.toFixed(0)}`).join(',') || 'none'}`);
  console.log(`[${stamp}] ${summary}`);

  const orders = decideOrders({
    equity,
    targets,
    positions,
    prices,
    metricsByCoin,
    entries: state.entries,
    flatten,
  });

  if (orders.length === 0) {
    console.log(`[${stamp}] no orders this rebalance (deltas below $${MIN_TRADE_USD} or no qualifying trend)`);
  }

  for (const order of orders) {
    const nextCounter = state.counter + 1;
    const clientOrderId = `mf1.${cfg.commit8}.${nextCounter}`;
    const request = {
      client_order_id: clientOrderId,
      symbol: order.symbol,
      asset_class: ASSET_CLASS,
      side: order.side,
      type: 'market',
      ...(order.side === 'buy' ? { notional: order.notional } : { qty: order.qty }),
      time_in_force: TIME_IN_FORCE,
    };
    if (cfg.dryRun) {
      // Advance the in-memory counter so printed ids are realistic; nothing
      // is persisted in dry-run, so no real id is consumed.
      state.counter = nextCounter;
      console.log(`[${stamp}] DRY_RUN would send ${JSON.stringify(request)} (${order.reason})`);
      continue;
    }
    // Persist the counter BEFORE sending: if we crash after the venue accepts
    // but before we record it, the id is still never reused.
    state.counter = nextCounter;
    saveState(cfg.stateFile, state);
    try {
      const accepted = await apiJson(cfg.baseUrl, cfg.apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(request),
      });
      const status = accepted.order?.status ?? 'accepted';
      const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
      console.log(`[${stamp}] ${order.side} ${order.side === 'buy' ? `$${order.notional}` : order.qty} ${order.symbol} id=${clientOrderId} order=${orderId} status=${status} (${order.reason})`);
      state.ordersPlaced += 1;
      if (order.side === 'buy') {
        const price = prices.get(order.coin);
        const prev = state.entries[order.coin];
        const prevQty = positions.get(order.coin)?.qty ?? 0;
        const addQty = Number(order.notional) / price;
        state.entries[order.coin] = {
          price: prev && prevQty > 0 ? (prev.price * prevQty + price * addQty) / (prevQty + addQty) : price,
          at: prev?.at ?? now,
          trimmed: prev?.trimmed ?? false,
        };
        if (!state.firstEntryAt) state.firstEntryAt = now;
      } else if (order.reason === 'trailing-trim-6pct' && state.entries[order.coin]) {
        state.entries[order.coin].trimmed = true;
      } else if (['trend-flip-exit', 'rotation-exit', 'drawdown-flatten'].includes(order.reason)) {
        delete state.entries[order.coin];
      }
      saveState(cfg.stateFile, state);
    } catch (err) {
      // Refused (venue-side): counter stays consumed, other orders still run.
      console.error(`[${stamp}] ${order.symbol} order refused: ${err.message}`);
    }
  }

  if (!cfg.dryRun) {
    state.lastRebalanceAt = now;
    saveState(cfg.stateFile, state);
  }
}

async function main() {
  const dryRun = process.env.DRY_RUN === '1';
  const cfg = {
    baseUrl: process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg',
    apiKey: dryRun ? (process.env.CT_API_KEY?.trim() || null) : requiredEnv(['CT_API_KEY']),
    commit8: (dryRun ? (process.env.RACE_COMMIT8?.trim() || '00000000') : requiredEnv(['RACE_COMMIT8'])).toLowerCase(),
    stateFile: process.env.STATE_FILE?.trim() || './bot-state.json',
    pollSec: Math.max(30, Number(process.env.POLL_INTERVAL_SEC) || 900),
    once: process.env.ONCE === '1',
    dryRun,
  };
  if (!COMMIT8_RE.test(cfg.commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  const state = loadState(cfg.stateFile);
  console.log(
    `Starting steady-perp-trend (universe=${UNIVERSE.join(',')}, maxGross=${MAX_GROSS_FRAC}, ` +
      `commit8=${cfg.commit8}, poll=${cfg.pollSec}s, dryRun=${cfg.dryRun}, counter=${state.counter}, ` +
      `firstEntryAt=${state.firstEntryAt ? new Date(state.firstEntryAt).toISOString() : 'none'})`,
  );

  for (;;) {
    try {
      await runCycle(cfg, state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (cfg.once) break;
    await new Promise((r) => setTimeout(r, cfg.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
