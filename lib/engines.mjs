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
  const bidSize = Math.floor(Math.max(0, baseSize * (1 - invRatio))); // long -> fewer bids
  const askSize = Math.floor(Math.max(0, baseSize * (1 + invRatio))); // long -> more asks
  return { bid, ask, bidSize, askSize, mid, invRatio };
}

/** Spread between best bid/ask expressed in ticks. */
export function spreadTicks(bestBidPrice, bestAskPrice, tick = 0.01) {
  if (bestBidPrice == null || bestAskPrice == null) return null;
  return Math.round((bestAskPrice - bestBidPrice) / tick);
}

/**
 * Engine 2 universe filter: medium-liquidity books only, i.e. spread within
 * [minSpreadTicks, maxSpreadTicks] (default 3..50 ticks).
 */
export function isMarketMakingCandidate({
  bestBidPrice,
  bestAskPrice,
  tick = 0.01,
  minSpreadTicks = 3,
  maxSpreadTicks = 50,
}) {
  const st = spreadTicks(bestBidPrice, bestAskPrice, tick);
  return st != null && st >= minSpreadTicks && st <= maxSpreadTicks;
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
