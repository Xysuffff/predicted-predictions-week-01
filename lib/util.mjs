// lib/util.mjs — deterministic ids, base32, UTC day key, tick math, book helpers.
// Zero external dependencies; used by scripts/bind.mjs, bot/bot.mjs and tests.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { REPO_ROOT } from './env.mjs';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; // RFC 4648 alphabet

/** RFC 4648 base32 (uppercase, unpadded). */
export function base32Encode(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function sha256(input) {
  return createHash('sha256').update(input, 'utf8').digest();
}

/**
 * Deterministic resting bind order id: mf1:<base32(sha256(inputs))[0:10]>.
 * Same inputs -> same id, so re-running scripts/bind.mjs is idempotent and
 * never spawns a second distinct bind order.
 */
export function bindClientId(commit8, marketId, side, price, size) {
  const digest = base32Encode(
    sha256(['bind', commit8, marketId, side, String(price), String(size)].join('|')),
  );
  return `mf1:${digest.slice(0, 10)}`;
}

/** Live order tag required by the bounty: mf1.<commit8>.<n> */
export function liveClientId(commit8, n) {
  return `mf1.${commit8}.${n}`;
}

export const LIVE_TAG_RE = /^mf1\.[0-9a-f]{8}\.\d+$/;
export const BIND_TAG_RE = /^mf1:[A-Z2-7]{10}$/;

/** 'YYYY-MM-DD' for a timestamp in UTC — the daily circuit-breaker boundary. */
export function utcDayKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

export function clamp(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x));
}

/** Snap a price onto the tick grid (nearest), returned as a clean float. */
export function roundToTick(price, tick) {
  return Number((Math.round(price / tick) * tick).toFixed(6));
}

export function floorToTick(price, tick) {
  return Number((Math.floor(price / tick + 1e-9) * tick).toFixed(6));
}

/** commit8: first 8 hex chars of git HEAD, or '00000000' when unavailable. */
export function resolveCommit8(explicit) {
  if (explicit && /^[0-9a-f]{8}$/.test(explicit)) return explicit;
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (/^[0-9a-f]{40}/.test(head)) return head.slice(0, 8);
  } catch {
    // no git binary, or repo without commits yet
  }
  return '00000000';
}

// --- orderbook helpers -------------------------------------------------------
// Books are shaped { bids: [{price, size}], asks: [{price, size}] }. The helpers
// are defensive: they tolerate size/quantity field names and unordered levels.

export function bestAsk(book) {
  if (!book || !Array.isArray(book.asks)) return null;
  let best = null;
  for (const a of book.asks) {
    const p = Number(a.price);
    const s = Number(a.size ?? a.quantity ?? 0);
    if (s > 0 && p > 0 && (best === null || p < best)) best = p;
  }
  return best;
}

export function bestBid(book) {
  if (!book || !Array.isArray(book.bids)) return null;
  let best = null;
  for (const b of book.bids) {
    const p = Number(b.price);
    const s = Number(b.size ?? b.quantity ?? 0);
    if (s > 0 && p > 0 && (best === null || p > best)) best = p;
  }
  return best;
}

/** Total size resting at the best ask level. */
export function sizeAtBestAsk(book) {
  if (!book || !Array.isArray(book.asks)) return 0;
  let best = null;
  let size = 0;
  for (const a of book.asks) {
    const p = Number(a.price);
    const s = Number(a.size ?? a.quantity ?? 0);
    if (s <= 0 || p <= 0) continue;
    if (best === null || p < best) {
      best = p;
      size = s;
    } else if (p === best) {
      size += s;
    }
  }
  return size;
}

/** Total size resting at the best bid level. */
export function sizeAtBestBid(book) {
  if (!book || !Array.isArray(book.bids)) return 0;
  let best = null;
  let size = 0;
  for (const b of book.bids) {
    const p = Number(b.price);
    const s = Number(b.size ?? b.quantity ?? 0);
    if (s <= 0 || p <= 0) continue;
    if (best === null || p > best) {
      best = p;
      size = s;
    } else if (p === best) {
      size += s;
    }
  }
  return size;
}
