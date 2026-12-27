#!/usr/bin/env node
// scripts/bind.mjs — place the resting "bind" order FAR BELOW the touch and
// persist the signed receipt to PREDICTED.json at the repo root.
//
// The client_order_id is deterministic: mf1:<base32(sha256(inputs))[0:10]> —
// identical inputs always produce the identical id, so re-running this script
// is idempotent and never fabricates a second bind order identity.
//
// Usage:
//   node scripts/bind.mjs --market <MARKET_ID> [--size 1] [--price 0.01]
//                         [--tick 0.01] [--base-url URL] [--out PATH] [--dry-run]
//
// Env (all read from .env at the repo root — never hardcoded):
//   PREDICTED_API_KEY   required unless --dry-run
//   BIND_MARKET_ID      default market when --market is omitted
//   PREDICTED_COMMIT8   override commit8 (else resolved from git HEAD)
//
// --dry-run computes everything (id, price, payload) with ZERO network access
// and writes the document with receipt.signed=false — used by tests/verify.sh.

import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PredictedApi } from '../lib/api.mjs';
import { getApiKey, REPO_ROOT } from '../lib/env.mjs';
import { bestBid, bindClientId, floorToTick, resolveCommit8, roundToTick } from '../lib/util.mjs';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--market') out.market = argv[(i += 1)];
    else if (a === '--size') out.size = Number(argv[(i += 1)]);
    else if (a === '--price') out.price = Number(argv[(i += 1)]);
    else if (a === '--tick') out.tick = Number(argv[(i += 1)]);
    else if (a === '--base-url') out.baseUrl = argv[(i += 1)];
    else if (a === '--out') out.out = argv[(i += 1)];
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

function writeJsonAtomic(filePath, obj) {
  const tmp = `${filePath}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  renameSync(tmp, filePath);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('see header of scripts/bind.mjs for usage');
    return;
  }

  const tick = Number.isFinite(args.tick) && args.tick > 0 ? args.tick : 0.01;
  const commit8 = resolveCommit8(process.env.PREDICTED_COMMIT8);
  const marketId = args.market ?? process.env.BIND_MARKET_ID ?? (args.dryRun ? 'DRYRUN-MARKET' : null);
  if (!marketId) throw new Error('--market is required (or set BIND_MARKET_ID in .env)');
  const side = 'buy';
  const outcome = 'YES';
  const size = Number.isFinite(args.size) && args.size > 0 ? Math.round(args.size) : 1;
  const outPath = args.out ? args.out : join(REPO_ROOT, 'PREDICTED.json');

  // --- price: resting bid far below the touch (never expected to fill) -------
  let price = args.price;
  let touchBid = null;
  let api = null;
  if (price == null && !args.dryRun) {
    api = new PredictedApi({ baseUrl: args.baseUrl, apiKey: getApiKey() });
    const book = await api.orderbook(marketId, outcome);
    touchBid = bestBid(book);
    if (touchBid == null) {
      price = tick; // empty book: park at the absolute floor
    } else {
      // 25 ticks under the touch — orders of magnitude deeper than any quote.
      price = Math.max(tick, floorToTick(touchBid - 25 * tick, tick));
    }
  } else if (price == null) {
    price = tick; // dry-run without a book: use the floor
  }
  price = roundToTick(price, tick);

  const clientOrderId = bindClientId(commit8, marketId, side, price, size);
  const orderPayload = {
    market_id: marketId,
    outcome,
    side,
    type: 'limit',
    time_in_force: 'gtc',
    post_only: true,
    price,
    size,
    client_order_id: clientOrderId,
  };

  // --- place the order + capture the signed receipt --------------------------
  let receipt;
  if (args.dryRun) {
    receipt = {
      status: 'dry-run',
      signed: false,
      note: 'computed offline via --dry-run; run without --dry-run to place the real bind order and store its signed receipt',
    };
  } else {
    api = api ?? new PredictedApi({ baseUrl: args.baseUrl, apiKey: getApiKey() });
    const resp = await api.placeOrder(orderPayload);
    const signature = resp?.signature ?? resp?.sig ?? null;
    receipt = {
      status: resp?.status ?? 'submitted',
      order_id: resp?.order_id ?? resp?.id ?? null,
      signature,
      signed: Boolean(signature),
      signed_at: resp?.signed_at ?? resp?.created_at ?? new Date().toISOString(),
      raw: resp,
    };
  }

  const doc = {
    version: 1,
    generated_at_utc: new Date().toISOString(),
    agent: { name: 'mf1', commit8 },
    repo: 'predicted-predictions-week-01',
    bind_order: {
      ...orderPayload,
      far_below_touch: true,
      touch_bid_at_placement: touchBid,
    },
    receipt,
  };

  if (existsSync(outPath)) {
    console.log(`[bind] overwriting existing ${outPath}`);
  }
  writeJsonAtomic(outPath, doc);

  console.log(`[bind] commit8=${commit8}`);
  console.log(`[bind] bind order: ${side} ${size} ${outcome} @ ${price} on ${marketId} (far below touch)`);
  console.log(`[bind] client_order_id: ${clientOrderId}`);
  console.log(`[bind] receipt: ${receipt.signed ? 'SIGNED' : receipt.status}`);
  if (!args.dryRun && !receipt.signed) {
    console.log('[bind] WARN: response carried no signature field — check the API response shape.');
  }
  console.log(`[bind] wrote ${outPath}`);
}

main().catch((err) => {
  console.error(`[bind] fatal: ${err.message}`);
  process.exit(1);
});
