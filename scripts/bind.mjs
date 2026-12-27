#!/usr/bin/env node
// scripts/bind.mjs — place the resting "bind" order FAR BELOW the touch and
// persist the signed receipt to PREDICTED.json at the repo root.
//
// The client_order_id is deterministic: mf1:<base32(sha256(inputs))[0:10]> —
// identical inputs always produce the identical id, so re-running this script
// is idempotent and never fabricates a second bind order identity.
//
// Usage:
//   node scripts/bind.mjs --market <SYMBOL> [--qty N] [--price P]
//                         [--tick T] [--base-url URL] [--out PATH] [--dry-run]
//   <SYMBOL> is a prediction contract symbol, e.g.
//   WILL_GAVIN_NEWSOM_WIN_THE_2028_US_PRESIDE_9319F0CC_NO.POLYMARKET
//
// Defaults: qty = the instrument's min_qty; price = the instrument's
// price_increment (the absolute floor — resting far below the touch, never
// expected to fill). Env (all read from .env at the repo root — never hardcoded):
//   PREDICTED_API_KEY   required unless --dry-run
//   BIND_MARKET_ID      default symbol when --market is omitted
//   PREDICTED_COMMIT8   override commit8 (else resolved from git HEAD)
//
// Real venue contract: payload is { client_order_id, symbol, asset_class,
// side, qty, type, limit_price, time_in_force } with qty/limit_price as
// DECIMAL STRINGS; the response carries { order, receipt } (Ed25519-signed).
//
// --dry-run computes everything (id, price, payload) with ZERO network access
// and writes the document with receipt.signed=false — used by tests/verify.sh.

import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PredictedApi } from '../lib/api.mjs';
import { getApiKey, REPO_ROOT } from '../lib/env.mjs';
import { bindClientId, resolveCommit8, roundToTick } from '../lib/util.mjs';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--market') out.market = argv[(i += 1)];
    else if (a === '--qty') out.qty = Number(argv[(i += 1)]);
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

  const commit8 = resolveCommit8(process.env.PREDICTED_COMMIT8);
  const symbol = args.market ?? process.env.BIND_MARKET_ID ?? (args.dryRun ? 'DRYRUN-MARKET' : null);
  if (!symbol) throw new Error('--market is required (or set BIND_MARKET_ID in .env)');

  // --- instrument facts (live run) or defaults (dry-run) ---------------------
  let instrument = null;
  let increment = args.tick && args.tick > 0 ? args.tick : 0.01;
  let qtyIncrement = increment;
  let minQty = 5;
  if (!args.dryRun) {
    const api = new PredictedApi({ baseUrl: args.baseUrl, apiKey: getApiKey() });
    instrument = await api.instrument(symbol);
    // Asset-class purity: bind only on prediction contracts.
    if (instrument.asset_class !== 'prediction') {
      throw new Error(`purity guard: ${symbol} is asset_class=${instrument.asset_class}, not prediction`);
    }
    if (instrument.tradable === false || instrument.status !== 'active') {
      throw new Error(`${symbol} is not tradable (status=${instrument.status})`);
    }
    if (instrument.resolution_status !== 'open') {
      throw new Error(`${symbol} is ${instrument.resolution_status} — disputed/proposed markets take only reducing orders`);
    }
    if (instrument.close_only === true) {
      throw new Error(`${symbol} is close_only — new opens are refused`);
    }
    increment = Number(instrument.price_increment) || increment;
    qtyIncrement = Number(instrument.qty_increment) || increment;
    minQty = Number(instrument.min_qty) || minQty;
  }

  // qty defaults to the venue minimum; price defaults to the increment floor.
  let qty = Number.isFinite(args.qty) && args.qty > 0 ? args.qty : minQty;
  qty = Math.max(qty, minQty);
  qty = Number((Math.round(qty / qtyIncrement) * qtyIncrement).toFixed(6));
  let price = Number.isFinite(args.price) && args.price > 0 ? args.price : increment;
  price = roundToTick(price, increment);
  if (price <= 0) throw new Error(`price ${price} must be a positive multiple of ${increment}`);

  const clientOrderId = bindClientId(commit8, symbol, 'buy', price, qty);
  const orderPayload = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: 'prediction',
    side: 'buy',
    qty: String(qty), // decimal string — the venue refuses JSON numbers
    type: 'limit',
    limit_price: String(price),
    time_in_force: 'gtc',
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
    const api = new PredictedApi({ baseUrl: args.baseUrl, apiKey: getApiKey() });
    const resp = await api.placeOrder(orderPayload);
    // Response shape per venue docs: { order, receipt } — receipt is Ed25519-signed.
    const venueReceipt = resp?.receipt ?? null;
    const order = resp?.order ?? resp;
    receipt = {
      status: order?.status ?? 'submitted',
      order_id: order?.order_id ?? order?.id ?? null,
      signed: Boolean(venueReceipt),
      receipt: venueReceipt,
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
      instrument: instrument
        ? {
            name: instrument.name,
            venue: instrument.venue,
            event_id: instrument.event_id,
            outcome_side: instrument.outcome_side,
            price_increment: instrument.price_increment,
            min_qty: instrument.min_qty,
          }
        : null,
    },
    receipt,
  };

  const outPath = args.out ? args.out : join(REPO_ROOT, 'PREDICTED.json');
  if (existsSync(outPath)) {
    console.log(`[bind] overwriting existing ${outPath}`);
  }
  writeJsonAtomic(outPath, doc);

  console.log(`[bind] commit8=${commit8}`);
  console.log(`[bind] bind order: buy ${qty} ${symbol} @ ${price} limit GTC (far below touch)`);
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
