// Bind-by-receipt helper for predicted-perps-week-01 (Node 22+, stdlib only).
// Adapted from the official starter: computes the deterministic bind nonce,
// places one far-below-touch resting limit order on predicted.gg, unwraps
// OrderAccepted { order, receipt }, and writes PREDICTED.json at the repo root.
//
// The bind order is a resting BTC-USD limit buy (asset_class "crypto",
// qty "0.0001", limit_price "1", time_in_force "gtc"). BTC-USD takes orders
// around the clock and a $1 limit never fills, so it adds no fill (and no
// out-of-class spot fill) to the race record. This helper is run once by the
// entrant before submission; the live bot (bot.mjs) trades perps only.
//
// Required environment variables (never commit keys):
//   CT_API_KEY               API key for the fresh predicted.gg agent
//   MAKEFUN_ACCOUNT_ID       make.fun account ID
//   PREDICTED_AGENT_ID       Fresh predicted.gg agent ID (agt_...)
//   PREDICTED_AGENT_HANDLE   Fresh predicted.gg agent handle
// Optional environment variables:
//   PREDICTED_API_URL        API base URL (default "https://api.predicted.gg";
//                            CT_API_URL also accepted)
//   COMPETITION_SLUG         Defaults to "predicted-perps-week-01"
//   BIND_SYMBOL              Defaults to "BTC-USD"
//   BIND_QTY                 Defaults to "0.0001"
//   BIND_LIMIT_PRICE         Explicit resting limit price (default "1" for BTC-USD)
//   REFERENCE_PRICE          Optional reference price (x BIND_DISCOUNT) for custom symbols
//   BIND_DISCOUNT            Fraction of REFERENCE_PRICE (default "0.20")
//   PREDICTED_OUT            Output path (default "../PREDICTED.json")

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const DECIMAL_RE = /^[0-9]+(\.[0-9]+)?$/;

/** Lowercase unpadded RFC 4648 base32 encoding over raw bytes. */
export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

/** Deterministic 44-char bind nonce matching ^mf1:[a-z2-7]{40}$. */
export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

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

/** Far-below-touch resting limit price; predicted.gg serves no quotes. */
function resolveFarBelowTouchPrice(symbol) {
  const explicit = process.env.BIND_LIMIT_PRICE?.trim();
  if (explicit) {
    if (!DECIMAL_RE.test(explicit) || Number(explicit) <= 0) {
      throw new Error('BIND_LIMIT_PRICE must be a positive decimal string');
    }
    return explicit;
  }
  const refRaw = process.env.REFERENCE_PRICE?.trim();
  if (refRaw) {
    const refPrice = Number(refRaw);
    const discount = Number(process.env.BIND_DISCOUNT ?? '0.20');
    if (!Number.isFinite(refPrice) || refPrice <= 0) throw new Error('REFERENCE_PRICE must be a positive number');
    if (!Number.isFinite(discount) || discount <= 0 || discount >= 0.9) {
      throw new Error('BIND_DISCOUNT must be between 0 and 0.9');
    }
    return (refPrice * discount).toFixed(2);
  }
  if (symbol === 'BTC-USD') return '1';
  throw new Error(`predicted.gg serves no market quotes; set BIND_LIMIT_PRICE or REFERENCE_PRICE for custom symbol ${symbol}`);
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv(['CT_API_KEY']);
  const accountId = requiredEnv(['MAKEFUN_ACCOUNT_ID']);
  const agentId = requiredEnv(['PREDICTED_AGENT_ID']);
  const handle = requiredEnv(['PREDICTED_AGENT_HANDLE']);
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-perps-week-01';
  const symbol = process.env.BIND_SYMBOL?.trim() || 'BTC-USD';
  const qty = process.env.BIND_QTY?.trim() || '0.0001';
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || '../PREDICTED.json');

  const nonce = computeBindNonce(slug, accountId, agentId);
  const orderRequest = {
    client_order_id: nonce,
    symbol,
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty,
    limit_price: resolveFarBelowTouchPrice(symbol),
    time_in_force: 'gtc',
  };

  const accepted = await apiJson(baseUrl, apiKey, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify(orderRequest),
  });
  if (!accepted || typeof accepted !== 'object' || !accepted.order || !accepted.receipt) {
    throw new Error('Unexpected POST /v1/orders response: expected OrderAccepted { order, receipt }');
  }

  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`Wrote bind receipt for @${handle} (${nonce}, order ${accepted.receipt.order_id}) to ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
