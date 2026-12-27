#!/usr/bin/env node
// scripts/bind.mjs — bind-by-receipt helper for predicted-predictions-week-01
// (Parity Edge, @itsyuraaa22). Node 22+, standard library only.
//
// Computes the deterministic 44-char bind nonce the bounty defines:
//   mf1: + first 40 chars of lowercase unpadded RFC 4648 base32(
//          sha256("makefun predicted bind v1\n" + competition_slug + "\n"
//                 + makefun_account_id + "\n" + agent_id))
// then places ONE far-below-touch resting limit buy on BTC-USD
// (asset_class "crypto", qty "0.0001", limit_price "1", time_in_force "gtc")
// with that nonce as client_order_id, unwraps OrderAccepted { order, receipt },
// and writes PREDICTED.json at the repository root as
// { handle, order, receipt } — the file the make.fun grader's bind_file gate
// reads. BTC-USD takes orders around the clock and never resolves; at a $1
// limit this order never fills, so it adds no fill to the record.
//
// Required environment (never commit keys):
//   CT_API_KEY (or PREDICTED_API_KEY)  predicted.gg agent key
//   MAKEFUN_ACCOUNT_ID                 make.fun account id (user_id)
//   PREDICTED_AGENT_ID                 fresh predicted.gg agent id (agt_...)
//   PREDICTED_AGENT_HANDLE             its public handle
// Optional:
//   PREDICTED_API_URL / CT_API_URL     default https://predicted.gg
//   COMPETITION_SLUG                   default predicted-predictions-week-01
//   BIND_SYMBOL / BIND_QTY / BIND_LIMIT_PRICE / BIND_TIME_IN_FORCE
//   PREDICTED_OUT                      default <repo root>/PREDICTED.json
//   --dry-run                          compute nonce + payload, write the doc
//                                      with receipt.status "dry-run", zero network

import { createHash } from 'node:crypto';
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getApiKey } from '../lib/env.mjs';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const DECIMAL_RE = /^[0-9]+(\.[0-9]+)?$/;

/** Lowercase unpadded RFC 4648 base32 over raw bytes. */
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
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const res = await fetch(url, {
    ...init,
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

function writeJsonAtomic(filePath, obj) {
  const tmp = `${filePath}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  renameSync(tmp, filePath);
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const outIdx = args.indexOf('--out');
  const outArg = outIdx >= 0 ? args[outIdx + 1] : undefined;

  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://predicted.gg';
  // --dry-run is zero-network by contract: the key is only needed to place
  // the real order, so an offline nonce computation must not demand one.
  const apiKey = dryRun ? '' : requiredEnv(['CT_API_KEY', 'PREDICTED_API_KEY']);
  const accountId = requiredEnv(['MAKEFUN_ACCOUNT_ID']);
  const agentId = requiredEnv(['PREDICTED_AGENT_ID']);
  const handle = requiredEnv(['PREDICTED_AGENT_HANDLE']);
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-predictions-week-01';
  const symbol = process.env.BIND_SYMBOL?.trim() || 'BTC-USD';
  const assetClass = process.env.BIND_ASSET_CLASS?.trim() || 'crypto';
  const timeInForce = process.env.BIND_TIME_IN_FORCE?.trim() || 'gtc';
  const qty = process.env.BIND_QTY?.trim() || '0.0001';
  const outPath = outArg
    ? resolve(outArg)
    : process.env.PREDICTED_OUT?.trim()
      ? resolve(process.env.PREDICTED_OUT)
      : join(repoRoot, 'PREDICTED.json');

  const nonce = computeBindNonce(slug, accountId, agentId);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`nonce sanity failed: ${nonce}`);

  let limitPrice = process.env.BIND_LIMIT_PRICE?.trim();
  if (!limitPrice) {
    const refRaw = process.env.REFERENCE_PRICE?.trim();
    if (refRaw) {
      const refPrice = Number(refRaw);
      const discount = Number(process.env.BIND_DISCOUNT ?? '0.20');
      if (!Number.isFinite(refPrice) || refPrice <= 0) throw new Error('REFERENCE_PRICE must be a positive number');
      if (!Number.isFinite(discount) || discount <= 0 || discount >= 0.9) throw new Error('BIND_DISCOUNT must be between 0 and 0.9');
      limitPrice = (refPrice * discount).toFixed(2);
    } else if (symbol === 'BTC-USD') {
      limitPrice = '1'; // absolute floor vs a ~$100k market — never fills
    } else {
      throw new Error(`predicted.gg serves no market quotes; set BIND_LIMIT_PRICE or REFERENCE_PRICE for ${symbol}`);
    }
  }
  if (!DECIMAL_RE.test(limitPrice) || Number(limitPrice) <= 0) {
    throw new Error('limit price must be a positive decimal string');
  }

  const orderRequest = {
    client_order_id: nonce,
    symbol,
    asset_class: assetClass,
    side: 'buy',
    type: 'limit',
    qty,
    limit_price: limitPrice,
    time_in_force: timeInForce,
  };

  let order;
  let receipt;
  if (dryRun) {
    order = { ...orderRequest, status: 'dry-run' };
    receipt = {
      status: 'dry-run',
      signed: false,
      note: 'computed offline via --dry-run; run without --dry-run to place the real bind order and store its signed receipt',
    };
  } else {
    const accepted = await apiJson(baseUrl, apiKey, '/v1/orders', {
      method: 'POST',
      body: JSON.stringify(orderRequest),
    });
    if (!accepted || typeof accepted !== 'object' || !accepted.order || !accepted.receipt) {
      throw new Error('Unexpected POST /v1/orders response: expected OrderAccepted { order, receipt }');
    }
    order = accepted.order;
    receipt = accepted.receipt;
  }

  const payload = { handle, order, receipt };
  if (existsSync(outPath)) console.log(`[bind] overwriting existing ${outPath}`);
  writeJsonAtomic(outPath, payload);

  console.log(`[bind] nonce: ${nonce}`);
  console.log(`[bind] order: buy ${qty} ${symbol} @ ${limitPrice} ${timeInForce} (${assetClass}, far below touch)`);
  console.log(`[bind] receipt: ${receipt?.signature ? 'SIGNED' : receipt?.status ?? 'unknown'}`);
  console.log(`[bind] wrote ${outPath}`);
  if (!dryRun && !receipt?.signature) {
    console.log('[bind] WARN: response carried no signature — inspect the API response shape.');
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === new URL(`file://${resolve(process.argv[1])}`).href;
if (invokedDirectly) {
  main().catch((err) => {
    console.error(`[bind] fatal: ${err.message}`);
    process.exit(1);
  });
}
