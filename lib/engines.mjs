// lib/engines.mjs — pure, offline-testable strategy engines for bot/bot.mjs.
//
// No I/O, no env access, no network: every function takes plain data and
// returns plain data, so tests/verify.sh exercises the exact production logic.

import { bestAsk, bestBid, sizeAtBestAsk, roundToTick, clamp } from './util.mjs';

export const ARB_THRESHOLD_DEFAULT = 0.99; // buy the YES+NO pair below this
export const MIN_ARB_EDGE_DEFAULT = 0.002; // skip dust edges (fees/slippage buffer)
export const DAILY_STOP_LOSS_DEFAULT = -0.015; // halt new opens at -1.5% on the UTC day
export const DAILY_PROFIT_CUT_DEFAULT = 0.04; // halve sizing at +4% on the UTC day

/**
 * Engine 1 — Sum-to-1 arbitrage.
 * Fires when ask(YES) + ask(NO) < threshold: buying one YES and one NO for
 * less than 1 locks in (1 - cost) per pair, since the pair settles to exactly 1.
 */
export function detectSumToOneArb(
  bookYes,
  bookNo,
  { threshold = ARB_THRESHOLD_DEFAULT, minEdge = MIN_ARB_EDGE_DEFAULT } = {},
) {
  const askYes = bestAsk(bookYes);
  const askNo = bestAsk(bookNo);
  if (askYes == null || askNo == null) return { arb: false, reason: 'empty_book' };
  const cost = Number((askYes + askNo).toFixed(10));
  if (cost >= threshold) return { arb: false, reason: 'no_edge', cost, askYes, askNo };
  const edge = Number((1 - cost).toFixed(10));
  if (edge < minEdge) {
    return { arb: false, reason: 'edge_below_min', cost, edge, askYes, askNo };
  }
  return {
    arb: true,
    cost,
    edge,
    askYes,
    askNo,
    sizeYes: sizeAtBestAsk(bookYes),
    sizeNo: sizeAtBestAsk(bookNo),
  };
}

/**
 * Engine 2 — Micro market making with linear inventory skew.
 * Quotes one tick either side of mid (+skew). Long inventory shifts both quotes
 * DOWN (softer bid, more aggressive ask) and shrinks bid size / grows ask size,
 * so net exposure decays toward zero instead of compounding.
 */
export function computeQuotes({
  bestBidPrice,
  bestAskPrice,
  tick = 0.01,
  inventory = 0,
  maxInventory = 50,
  baseSize = 5,
  skewTicks = 2,
}) {
  if (bestBidPrice == null || bestAskPrice == null) return null;
  const mid = (bestBidPrice + bestAskPrice) / 2;
  const invRatio = clamp(maxInventory > 0 ? inventory / maxInventory : 0, -1, 1);
  const shift = Math.round(invRatio * skewTicks) * tick; // long -> quotes shift DOWN
  let bid = roundToTick(mid - shift - tick, tick);
  let ask = roundToTick(mid - shift + tick, tick);
  bid = clamp(bid, tick, 1 - 2 * tick);
  ask = clamp(ask, bid + tick, 1 - tick);
  // Quadratic size taper: the size-adding side decays to 0 as inventory
  // approaches the cap, the size-shedding side grows up to 4x base — a much
  // harder push back toward flat than the old linear taper.
  const bidSize = Math.floor(Math.max(0, baseSize * (1 - invRatio) ** 2));
  const askSize = Math.floor(Math.max(0, baseSize * (1 + invRatio) ** 2));
  return { bid, ask, bidSize, askSize, mid, invRatio };
}

/** Spread between best bid/ask expressed in ticks. */
export function spreadTicks(bestBidPrice, bestAskPrice, tick = 0.01) {
  if (bestBidPrice == null || bestAskPrice == null) return null;
  return Math.round((bestAskPrice - bestBidPrice) / tick);
}

/**
 * Engine 2 universe filter: healthy books only, i.e. spread within
 * [minSpreadTicks, maxSpreadTicks] (default 4..25 ticks — wide enough to pay
 * for adverse selection, narrow enough to be a real market).
 */
export function isMarketMakingCandidate({
  bestBidPrice,
  bestAskPrice,
  tick = 0.01,
  minSpreadTicks = 4,
  maxSpreadTicks = 25,
}) {
  const st = spreadTicks(bestBidPrice, bestAskPrice, tick);
  return st != null && st >= minSpreadTicks && st <= maxSpreadTicks;
}

/**
 * Engine 2 flow filter: one-way tape = adverse selection. Given our own fills
 * on one symbol over the last hour ([{side: 'buy'|'sell'}...]), returns true
 * when volume is heavy (>= minFills) and the minority side is thin
 * (< maxMinorityRatio of the total) — we are being picked off in one direction.
 */
export function isOneWayFlow({ events = [], minFills = 6, maxMinorityRatio = 0.25 } = {}) {
  if (!Array.isArray(events) || events.length < minFills) return false;
  let buys = 0;
  for (const e of events) {
    if (String(e?.side ?? '').toLowerCase() === 'buy') buys += 1;
  }
  const sells = events.length - buys;
  return Math.min(buys, sells) / events.length < maxMinorityRatio;
}

/**
 * Engine 2 trend filter: don't quote into a moving market. Compares the
 * current mid against the oldest mid still inside the window; a move of
 * >= maxMoveTicks * tick in that window means the market is trending and
 * resting quotes would be run over (the Houthis Taiz failure mode).
 */
export function isTrendingMarket({
  history = [],
  mid,
  windowMs = 600_000,
  maxMoveTicks = 5,
  tick = 0.01,
  now = Date.now(),
} = {}) {
  if (!Number.isFinite(mid)) return false;
  let oldest = null;
  for (const h of history) {
    const ts = Number(h?.ts);
    const m = Number(h?.mid);
    if (!Number.isFinite(ts) || !Number.isFinite(m)) continue;
    if (now - ts > windowMs) continue;
    if (oldest === null || ts < oldest.ts) oldest = { ts, mid: m };
  }
  if (oldest === null) return false; // not enough history yet
  return Math.abs(mid - oldest.mid) >= maxMoveTicks * tick;
}

/**
 * Engine 3 — Daily UTC circuit breaker.
 * dailyReturn = (equity - dayStartEquity) / dayStartEquity, reset at 00:00 UTC
 * by the bot (state.utcDay roll).  halt  <= stopLoss  -> no NEW positions
 *  sizeFactor 0.5 when dailyReturn >= profitCut (profit protection).
 */
export function circuitBreaker({
  dayStartEquity,
  equity,
  stopLoss = DAILY_STOP_LOSS_DEFAULT,
  profitCut = DAILY_PROFIT_CUT_DEFAULT,
}) {
  if (!(dayStartEquity > 0)) {
    return { allowNew: true, sizeFactor: 1, dailyReturn: 0, halt: false };
  }
  const dailyReturn = (equity - dayStartEquity) / dayStartEquity;
  const halt = dailyReturn <= stopLoss;
  return {
    allowNew: !halt,
    sizeFactor: dailyReturn >= profitCut ? 0.5 : 1,
    dailyReturn,
    halt,
  };
}

/**
 * Asset-class purity guard: prediction market contracts ONLY.
 * Checks the usual field names; anything untagged is treated as NOT tradable
 * (allowUntagged=false default) — purity beats fill count.
 */
export function isPredictionMarket(market, { allowUntagged = false } = {}) {
  if (!market) return false;
  const raw =
    market.asset_class ??
    market.assetClass ??
    market.market_type ??
    market.marketType ??
    market.category ??
    market.type;
  const tags = Array.isArray(market.tags) ? market.tags.join(',') : (market.tags ?? '');
  const hay = `${raw ?? ''} ${tags}`.toLowerCase();
  if (!hay.trim()) return allowUntagged;
  return hay.includes('prediction') || hay.includes('binary') || hay.includes('yes/no');
}
