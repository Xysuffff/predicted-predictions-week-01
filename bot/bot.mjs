#!/usr/bin/env node
// bot/bot.mjs — live trading bot for predicted.gg (paper trading venue).
//
// Venue facts (verified against the live API + /docs, 2026-12-27):
//   * Base https://predicted.gg; auth `Bearer <key>`; ALL amounts/prices are
//     decimal strings; order fields are exactly { client_order_id, symbol,
//     asset_class, side, qty|notional, type, limit_price, time_in_force }.
//   * The venue sends NO market data (no orderbook endpoint) — quotes come
//     from QUOTES_URL (bring your own). Without it the engines stay idle.
//   * Fills endpoint pages ASCENDING from `after` — scan with a high-water
//     offset or everything past the first page is never seen.
//
// Engines (pure logic lives in lib/engines.mjs), in priority order:
//   1. Sum-to-1 arbitrage  — buy YES+NO when ask(YES) + ask(NO) < 0.99.
//      PRIORITY ENGINE: runs first every tick and owns the order budget;
//      pairs are self-hedging (settle to exactly 1), so they are capped by
//      spend/pairs per market, not by directional inventory. Stale GTC legs
//      are pulled after ARB_ORDER_TTL_MS so old edges never rest as toxic
//      directional orders.
//   2. Micro market making — two-sided quotes ONLY on healthy books
//      (spread 4–25 ticks, fresh quotes) with hard anti-adverse-selection
//      gates: per-symbol fill cooldown, per-symbol hourly fill cap, one-way
//      flow filter, and a trend filter. Any gate hit pulls ALL resting
//      quotes for that symbol out of the market. Inventory skew reads REAL
//      net positions (synced from /v1/positions every tick) with a
//      quadratic size taper, so exposure actually mean-reverts.
//   3. Daily UTC breaker   — PnL state resets at 00:00 UTC; NO new positions
//                            once daily drawdown <= -1.5%; sizing cut 50% at
//                            daily profit >= +4%
//
// Lessons from the 2026-12-27 Houthis Taiz loss (212 fills, one market):
//   * Inventory MUST come from the venue's positions endpoint. Counting
//     placed orders kept "inventory" at ~0 forever (two-sided quotes net
//     out at placement), so the skew never engaged while the real position
//     grew to +415 YES-equivalent contracts.
//   * Re-quoting immediately after a fill re-feeds the same market: fills
//     now arm a per-symbol cooldown and count toward an hourly cap.
//   * Orders are only worth placing when they are meaningfully sized.
//
// Hard rules enforced in this file:
//   * Prediction market contracts ONLY — asset_class is checked when building
//     the universe AND again inside the order path (purity guard).
//   * Every live order is tagged client_order_id = mf1.<commit8>.<n>.
//   * PREDICTED_API_KEY is read from .env — never hardcoded, never logged.
//   * Venue caps 60 orders/min per key: per-cycle order budget, price-threshold
//     re-quotes (no cancel/replace churn at unchanged prices) and a cooldown
//     pause on any 429/503 (honouring Retry-After).
//
// Node >= 22, ESM, zero external dependencies.

import { PredictedApi } from '../lib/api.mjs';
import { getApiKey } from '../lib/env.mjs';
import {
  bestAsk,
  bestBid,
  liveClientId,
  resolveCommit8,
  roundToTick,
  utcDayKey,
} from '../lib/util.mjs';
import {
  circuitBreaker,
  computeQuotes,
  detectSumToOneArb,
  isMarketMakingCandidate,
  isOneWayFlow,
  isPredictionMarket,
  isTrendingMarket,
} from '../lib/engines.mjs';

// --- configuration (env-overridable, all optional except the key) -----------
const envStr = (k, d) => {
  const v = process.env[k];
  return v == null || v === '' ? d : v;
};
const envNum = (k, d) => {
  const v = Number(process.env[k]);
  return Number.isFinite(v) && process.env[k] !== '' ? v : d;
};

const CFG = {
  // Venue allows 60 orders/min per key — keep the loop slow enough that a full
  // re-quote cycle cannot approach that. INTERVAL_MS wins over BOT_INTERVAL_MS.
  intervalMs: envNum('INTERVAL_MS', envNum('BOT_INTERVAL_MS', 20_000)),
  maxInstruments: envNum('MAX_INSTRUMENTS', 20),
  tick: envNum('TICK', 0.01),
  quotesUrl: envStr('QUOTES_URL', ''), // bring-your-own quote feed (venue sends none)
  // Rate-limit hygiene
  maxOrdersPerCycle: envNum('MAX_ORDERS_PER_CYCLE', 10), // hard cap per loop tick
  cooldownMs: envNum('RATE_LIMIT_COOLDOWN_MS', 20_000), // pause after any 429/503
  mmRequoteTicks: envNum('MM_REQUOTE_THRESHOLD_TICKS', 3), // re-quote only when price moves >= N ticks
  arbRequoteTicks: envNum('ARB_REQUOTE_THRESHOLD_TICKS', 1), // re-fire arb only when cost moves >= N ticks
  // Quote freshness — the venue's fill oracle runs on ~500ms Polymarket data;
  // acting on quotes older than this is adverse selection, not edge.
  arbMaxQuoteAgeMs: envNum('ARB_MAX_QUOTE_AGE_MS', 5_000),
  mmMaxQuoteAgeMs: envNum('MM_MAX_QUOTE_AGE_MS', 8_000),
  // Engine 1 (priority)
  arbThreshold: envNum('ARB_THRESHOLD', 0.99),
  minArbEdge: envNum('MIN_ARB_EDGE', 0.002),
  maxArbSpendPerMarket: envNum('MAX_ARB_SPEND_PER_MARKET', 500),
  maxArbPairsPerMarket: envNum('MAX_ARB_PAIRS_PER_MARKET', 500),
  arbOrderTtlMs: envNum('ARB_ORDER_TTL_MS', 90_000), // cancel unfilled arb legs older than this
  // Engine 2
  mmMinSpreadTicks: envNum('MM_MIN_SPREAD_TICKS', 4),
  mmMaxSpreadTicks: envNum('MM_MAX_SPREAD_TICKS', 25),
  mmBaseSize: envNum('MM_BASE_SIZE', 25),
  mmSkewTicks: envNum('MM_SKEW_TICKS', 4),
  mmFillCooldownMs: envNum('MM_FILL_COOLDOWN_MS', 120_000), // no re-quote within N s of a fill
  mmMaxFillsPerHour: envNum('MM_MAX_FILLS_PER_HOUR', 24), // per-symbol hourly fill cap
  mmFlowMinFills: envNum('MM_FLOW_MIN_FILLS', 6), // one-way flow detector needs this many fills
  mmFlowMaxMinorityRatio: envNum('MM_FLOW_MAX_MINORITY_RATIO', 0.25),
  mmTrendWindowMs: envNum('MM_TREND_WINDOW_MS', 600_000),
  mmTrendSkipTicks: envNum('MM_TREND_SKIP_TICKS', 5), // mid moved >= N ticks in window -> no MM
  // Risk
  maxInventory: envNum('MAX_INVENTORY', 60), // max |net contracts| per symbol (real positions)
  maxNotionalPerOrder: envNum('MAX_NOTIONAL_PER_ORDER', 500),
  dailyStopLoss: envNum('DAILY_STOP_LOSS', -0.015),
  dailyProfitCut: envNum('DAILY_PROFIT_CUT', 0.04),
};

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

const state = {
  commit8: '00000000',
  seq: 0,
  openQuotes: new Map(), // symbol -> [{clientOrderId, orderId}]
  inventory: new Map(), // symbol -> REAL net contracts, synced from /v1/positions
  fills1h: new Map(), // symbol -> [{ts, side}] our fills over the last hour
  midHistory: new Map(), // symbol -> [{ts, mid}] rolling quote-mid history
  arbLegs: new Map(), // clientOrderId -> {orderId, ts, eventId} of live arb legs
  seenFills: new Set(),
  fillsPrimed: false, // first scan after start: seed state, don't re-count PnL
  fillScanAfter: 0, // high-water offset — fills page ascending from `after`
  utcDay: utcDayKey(),
  dayStartEquity: null,
  lastEquity: null,
  dailyRealized: 0,
  haltedLogOnce: false,
  quotesIdleLogOnce: false,
  lastSizeFactor: 1,
  // Rate-limit hygiene
  cooldownUntil: 0, // skip whole ticks until this timestamp (armed on 429/503)
  cooldownLogged: false,
  ordersThisCycle: 0,
  lastPlaced: new Map(), // symbol -> {bid, ask, inventory, ts} of the resting quotes
  lastArb: new Map(), // eventId -> {cost, ts} of the last fired arb signal
  stats: {
    ordersPlaced: 0,
    mmSkippedDup: 0,
    arbSkippedDup: 0,
    rateLimited: 0,
    arbSkippedStale: 0,
    mmSkippedStale: 0,
    arbLegsCancelled: 0,
    mmGates: {}, // 'fill-cooldown' | 'fill-cap' | 'one-way-flow' | 'trending' -> count
  },
};

function nextClientId() {
  state.seq += 1;
  return liveClientId(state.commit8, state.seq);
}

function invOf(symbol) {
  return state.inventory.get(symbol) ?? 0;
}

/** Quote age in ms (quotes-server stamps age_ms; missing -> treat as fresh). */
function ageOf(q) {
  const a = Number(q?.ageMs);
  return Number.isFinite(a) ? a : 0;
}

/** Record a 429/503 and arm the cooldown (honouring Retry-After when present). */
function noteRateLimit(err) {
  if (err?.status !== 429 && err?.status !== 503) return false;
  const extra = Number.isFinite(err?.retryAfterMs) ? err.retryAfterMs : 0;
  const until = Date.now() + Math.max(CFG.cooldownMs, extra) + Math.floor(Math.random() * 3000);
  if (until > state.cooldownUntil) state.cooldownUntil = until;
  state.stats.rateLimited += 1;
  log(`WARN ${err.status} rate-limited — pausing until ${new Date(state.cooldownUntil).toISOString()}`);
  return true;
}

/** Remaining per-cycle order budget. */
function budgetLeft() {
  return Math.max(0, CFG.maxOrdersPerCycle - state.ordersThisCycle);
}

/**
 * Synthesize a book from a bring-your-own quote so the pure engines
 * (lib/engines.mjs) stay unchanged: { bids: [...], asks: [...] }.
 */
function bookFromQuote(q) {
  return {
    bids: [{ price: q.bid, size: q.size }],
    asks: [{ price: q.ask, size: q.size }],
  };
}

/**
 * Load external quotes (QUOTES_URL). Expected JSON: either an array of
 * {symbol, bid, ask, size?, age_ms?} rows or an object { "<symbol>": {...} }.
 * Returns a Map(symbol -> {bid, ask, size, ageMs}) or null when unconfigured.
 */
async function loadQuotes() {
  if (!CFG.quotesUrl) return null;
  try {
    const res = await fetch(CFG.quotesUrl, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const rows = Array.isArray(data)
      ? data
      : Array.isArray(data?.quotes)
        ? data.quotes
        : Object.entries(data ?? {}).map(([symbol, q]) => ({ symbol, ...q }));
    const map = new Map();
    for (const q of rows) {
      const bid = Number(q?.bid);
      const ask = Number(q?.ask);
      if (!q?.symbol || !Number.isFinite(bid) || !Number.isFinite(ask)) continue;
      map.set(q.symbol, {
        bid,
        ask,
        size: Number(q.size) || 1000,
        ageMs: Number(q.age_ms) || 0,
      });
    }
    return map;
  } catch (err) {
    log(`WARN quotes: ${err.message}`);
    return null;
  }
}

/**
 * Place one live order on a prediction contract symbol. Enforces, in order:
 * asset-class purity guard, min-qty floor (refuses to inflate small quotes up
 * to min_qty), notional cap, bounty tagging (mf1.<commit8>.<n>), venue field
 * contract (decimal-string amounts, no unnamed fields).
 */
async function placeLiveOrder(api, instrument, { side, price, size }) {
  if (instrument?.asset_class !== 'prediction') {
    throw new Error(`purity guard: refusing non-prediction instrument ${instrument?.symbol ?? '?'}`);
  }
  if (state.ordersThisCycle >= CFG.maxOrdersPerCycle) {
    throw new Error(`order budget exhausted this cycle (${state.ordersThisCycle}/${CFG.maxOrdersPerCycle})`);
  }
  state.ordersThisCycle += 1;
  state.stats.ordersPlaced += 1;
  const increment = Number(instrument.price_increment) || CFG.tick;
  const qtyIncrement = Number(instrument.qty_increment) || increment;
  const minQty = Number(instrument.min_qty) || 1;
  const px = roundToTick(price, increment);
  const qty = Number((Math.round(size / qtyIncrement) * qtyIncrement).toFixed(6));
  if (qty < minQty) {
    throw new Error(`size ${qty} below min_qty ${minQty} — refusing to inflate`);
  }
  const notional = px * qty;
  if (notional > CFG.maxNotionalPerOrder) {
    throw new Error(`notional cap: ${notional.toFixed(4)} > ${CFG.maxNotionalPerOrder}`);
  }
  const clientOrderId = nextClientId();
  const payload = {
    client_order_id: clientOrderId, // bounty tag: mf1.<commit8>.<n> (also idempotency key)
    symbol: instrument.symbol,
    asset_class: 'prediction',
    side,
    qty: String(qty), // decimal strings — the venue refuses JSON numbers
    type: 'limit',
    limit_price: String(px),
    time_in_force: 'gtc',
  };
  const resp = await api.placeOrder(payload);
  const orderId = resp?.order?.order_id ?? resp?.order?.id ?? clientOrderId;
  log(`ORDER ${clientOrderId} ${side} ${qty} ${instrument.symbol} @ ${px} -> ${resp?.order?.status ?? 'sent'}`);
  return { resp, clientOrderId, orderId, payload };
}

async function cancelQuotes(api, symbol) {
  const quotes = state.openQuotes.get(symbol);
  if (!quotes || quotes.length === 0) return;
  for (const q of quotes) {
    try {
      await api.cancelOrder(q.orderId ?? q.clientOrderId);
    } catch (err) {
      if (err?.status !== 404) {
        noteRateLimit(err);
        log(`WARN cancel ${q.clientOrderId}: ${err.message}`);
      }
    }
  }
  state.openQuotes.set(symbol, []);
}

// --- Engine 1: sum-to-1 arbitrage on YES/NO pairs of one event --------------
async function runArbitrage(api, pair, cb, quotes) {
  if (!cb.allowNew) return; // Engine 3: no new exposure while halted
  const qy = quotes.get(pair.yes.symbol);
  const qn = quotes.get(pair.no.symbol);
  if (!qy || !qn) return;

  // Freshness gate: a "riskless" pair priced off stale quotes is just an
  // adverse-selection trade that settles to 1 too late.
  if (ageOf(qy) > CFG.arbMaxQuoteAgeMs || ageOf(qn) > CFG.arbMaxQuoteAgeMs) {
    state.stats.arbSkippedStale += 1;
    return;
  }

  const signal = detectSumToOneArb(bookFromQuote(qy), bookFromQuote(qn), {
    threshold: CFG.arbThreshold,
    minEdge: CFG.minArbEdge,
  });
  if (!signal.arb) return;

  // Duplicate guard: re-fire only when the pair cost moved by >= arbRequoteTicks.
  const lastArb = state.lastArb.get(pair.eventId);
  if (lastArb && Math.abs(signal.cost - lastArb.cost) < CFG.arbRequoteTicks * CFG.tick) {
    state.stats.arbSkippedDup += 1;
    return;
  }

  // The pair is self-hedging (YES+NO settles to exactly 1), so it is capped
  // by spend and pairs per market — NOT by directional inventory.
  const budgetPairs = Math.floor(CFG.maxArbSpendPerMarket / Math.max(signal.cost, CFG.tick * 2));
  let pairs = Math.min(
    Math.floor(signal.sizeYes ?? 0),
    Math.floor(signal.sizeNo ?? 0),
    budgetPairs,
    CFG.maxArbPairsPerMarket,
  );
  pairs = Math.max(pairs, 0);
  const minQty = Number(pair.yes.min_qty) || 1;
  if (pairs < minQty) {
    log(`ARB ${pair.eventId}: edge ${(signal.edge * 100).toFixed(2)}% but size ${pairs} < min_qty ${minQty}`);
    return;
  }
  log(`ARB ${pair.eventId}: ask(YES)=${signal.askYes} ask(NO)=${signal.askNo} cost=${signal.cost} edge=${(signal.edge * 100).toFixed(2)}% -> buying ${pairs} pair(s)`);
  if (budgetLeft() < 2) return; // a half-filled pair = directional exposure; wait for next cycle
  const first = await placeLiveOrder(api, pair.yes, { side: 'buy', price: signal.askYes, size: pairs });
  try {
    await placeLiveOrder(api, pair.no, { side: 'buy', price: signal.askNo, size: pairs });
  } catch (err) {
    // Never leave a half pair resting: unwind the first leg.
    noteRateLimit(err);
    log(`WARN arb ${pair.eventId}: second leg failed (${err.message}) — cancelling first leg`);
    try {
      await api.cancelOrder(first.orderId ?? first.clientOrderId);
    } catch (cerr) {
      if (cerr?.status !== 404) log(`WARN arb ${pair.eventId}: cancel first leg: ${cerr.message}`);
    }
    return;
  }
  state.arbLegs.set(first.clientOrderId, { orderId: first.orderId, ts: Date.now(), eventId: pair.eventId });
  state.lastArb.set(pair.eventId, { cost: signal.cost, ts: Date.now() });
}

/** Pull unfilled arb legs once they outlive ARB_ORDER_TTL_MS — a stale GTC leg
 *  resting at yesterday's edge is a directional toxic order. */
async function cancelStaleArbLegs(api) {
  const now = Date.now();
  for (const [coid, leg] of [...state.arbLegs.entries()]) {
    if (now - leg.ts < CFG.arbOrderTtlMs) continue;
    state.arbLegs.delete(coid); // one cleanup attempt; requeued only on rate-limit
    try {
      await api.cancelOrder(leg.orderId ?? coid); // 404 = already filled/gone — fine
      state.stats.arbLegsCancelled += 1;
    } catch (err) {
      if (err?.status !== 404) {
        if (noteRateLimit(err)) state.arbLegs.set(coid, leg);
        else log(`WARN arb leg cleanup ${coid}: ${err.message}`);
      }
    }
  }
}

// --- Engine 2: micro market making with real-inventory skew -----------------
async function runMarketMaking(api, instrument, cb, quotes) {
  const symbol = instrument.symbol;
  const q = quotes.get(symbol);
  if (!q) return;

  // Freshness gate: stale quote -> the venue's fresher oracle fills us for free.
  if (ageOf(q) > CFG.mmMaxQuoteAgeMs) {
    state.stats.mmSkippedStale += 1;
    return;
  }

  const now = Date.now();
  const tick = Number(instrument.price_increment) || CFG.tick;
  const book = bookFromQuote(q);
  const bb = bestBid(book);
  const ba = bestAsk(book);
  if (
    !isMarketMakingCandidate({
      bestBidPrice: bb,
      bestAskPrice: ba,
      tick,
      minSpreadTicks: CFG.mmMinSpreadTicks,
      maxSpreadTicks: CFG.mmMaxSpreadTicks,
    })
  ) {
    return;
  }

  const directional = invOf(symbol); // REAL net position from /v1/positions

  // Anti-adverse-selection gates. Any hit pulls ALL resting quotes out of the
  // market — quoting into a market that just filled us / is trending one way
  // is how the Houthis position got built. cancelQuotes() is a no-op when
  // nothing rests, so gating every tick costs no cancel/replace churn.
  const evts = state.fills1h.get(symbol) ?? [];
  const lastFillTs = evts.length ? Math.max(...evts.map((e) => e.ts)) : 0;
  const gate = (() => {
    if (evts.length >= CFG.mmMaxFillsPerHour) return 'fill-cap';
    if (lastFillTs && now - lastFillTs < CFG.mmFillCooldownMs) return 'fill-cooldown';
    if (isOneWayFlow({ events: evts, minFills: CFG.mmFlowMinFills, maxMinorityRatio: CFG.mmFlowMaxMinorityRatio })) {
      return 'one-way-flow';
    }
    if (
      isTrendingMarket({
        history: state.midHistory.get(symbol) ?? [],
        mid: (bb + ba) / 2,
        windowMs: CFG.mmTrendWindowMs,
        maxMoveTicks: CFG.mmTrendSkipTicks,
        tick,
        now,
      })
    ) {
      return 'trending';
    }
    return null;
  })();
  if (gate) {
    state.stats.mmGates[gate] = (state.stats.mmGates[gate] ?? 0) + 1;
    await cancelQuotes(api, symbol);
    state.lastPlaced.delete(symbol);
    return;
  }

  const q2 = computeQuotes({
    bestBidPrice: bb,
    bestAskPrice: ba,
    tick,
    inventory: directional,
    maxInventory: CFG.maxInventory,
    baseSize: CFG.mmBaseSize,
    skewTicks: CFG.mmSkewTicks,
  });
  if (!q2) return;

  // Duplicate guard: keep resting quotes when neither price (beyond the
  // threshold) nor inventory moved — cancel/replace churn was causing 429s.
  const last = state.lastPlaced.get(symbol);
  const resting = state.openQuotes.get(symbol);
  const priceMoved =
    !last ||
    Math.abs(q2.bid - last.bid) >= CFG.mmRequoteTicks * tick ||
    Math.abs(q2.ask - last.ask) >= CFG.mmRequoteTicks * tick;
  if (last && resting && resting.length > 0 && !priceMoved && directional === last.inventory) {
    state.stats.mmSkippedDup += 1;
    return; // nothing to do — existing orders remain resting
  }

  const roomToBuy = Math.max(0, CFG.maxInventory - directional);
  const roomToSell = Math.max(0, CFG.maxInventory + directional);
  let bidSize = Math.min(Math.floor(q2.bidSize * cb.sizeFactor), Math.floor(roomToBuy));
  let askSize = Math.min(Math.floor(q2.askSize * cb.sizeFactor), Math.floor(roomToSell));
  if (cb.halt) {
    // Breaker active: reduce-only — quote only the side that shrinks exposure.
    if (directional > 0) bidSize = 0;
    else if (directional < 0) askSize = 0;
    else {
      bidSize = 0;
      askSize = 0;
    }
  }
  // Never inflate a side up to min_qty — drop the side instead.
  const minQty = Number(instrument.min_qty) || 1;
  if (bidSize >= 1 && bidSize < minQty) bidSize = 0;
  if (askSize >= 1 && askSize < minQty) askSize = 0;

  const orders = [];
  if (bidSize >= 1) orders.push({ side: 'buy', price: q2.bid, size: bidSize });
  if (askSize >= 1) orders.push({ side: 'sell', price: q2.ask, size: askSize });
  if (orders.length === 0) {
    if (cb.halt) await cancelQuotes(api, symbol); // flat + halted: pull what's resting
    return;
  }
  if (orders.length > budgetLeft()) return; // keep resting quotes; retry next tick

  // Replace stale quotes (cancel-then-place) only once we know we'll re-place.
  await cancelQuotes(api, symbol);

  const placed = [];
  for (const o of orders) {
    try {
      const { resp, clientOrderId, orderId } = await placeLiveOrder(api, instrument, o);
      placed.push({ clientOrderId: resp?.order?.client_order_id ?? clientOrderId, orderId });
    } catch (err) {
      noteRateLimit(err);
      log(`WARN MM ${symbol}: ${err.message}`);
    }
  }
  state.openQuotes.set(symbol, placed);
  state.lastPlaced.set(symbol, { bid: q2.bid, ask: q2.ask, inventory: directional, ts: Date.now() });
}

// --- Engine 3 support: fills + positions sync --------------------------------
/**
 * Scan fills with an ascending high-water offset (the endpoint pages oldest
 * first — a fixed after:0 window goes blind past the first page). Updates the
 * rolling 1h per-symbol fill window used by the MM gates, and daily realized
 * PnL for the circuit breaker. The first scan after process start only seeds
 * state: those fills are already inside the account equity.
 */
async function syncFills(api) {
  const pageSize = 500;
  let rows = [];
  try {
    for (let page = 0; page < 4; page += 1) {
      const res = await api.fills({ after: state.fillScanAfter, limit: pageSize });
      const items = Array.isArray(res) ? res : (res?.items ?? res?.data ?? []);
      if (items.length === 0) break;
      rows = rows.concat(items);
      state.fillScanAfter += items.length;
      if (items.length < pageSize) break;
    }
  } catch (err) {
    noteRateLimit(err);
    return; // fills are best-effort; breaker still works off equity
  }

  const now = Date.now();
  const hourAgo = now - 3_600_000;
  for (const f of rows) {
    const fid = String(
      f.fill_id ?? f.id ?? `${f.client_order_id ?? ''}:${f.price ?? ''}:${f.qty ?? ''}:${f.created_at ?? ''}`,
    );
    if (state.seenFills.has(fid)) continue;
    state.seenFills.add(fid);
    const sym = f.symbol;
    const tsMs = Date.parse(f.filled_at ?? f.created_at ?? '');
    if (sym && Number.isFinite(tsMs)) {
      if (!state.fills1h.has(sym)) state.fills1h.set(sym, []);
      state.fills1h.get(sym).push({ ts: tsMs, side: String(f.side ?? '').toLowerCase() });
    }
    // Only count PnL stamped on the current UTC day (day resets at 00:00 UTC).
    const ts = f.created_at ?? f.filled_at;
    if (!state.fillsPrimed && ts && !String(ts).startsWith(state.utcDay)) continue;
    const pnl = Number(f.realized_pnl ?? f.pnl ?? 0);
    if (Number.isFinite(pnl)) state.dailyRealized += pnl;
  }
  state.fillsPrimed = true;

  // Prune the 1h fill windows.
  for (const [sym, evts] of state.fills1h) {
    const kept = evts.filter((e) => e.ts > hourAgo);
    if (kept.length) state.fills1h.set(sym, kept);
    else state.fills1h.delete(sym);
  }
  if (state.seenFills.size > 20_000) {
    state.seenFills = new Set(Array.from(state.seenFills).slice(-10_000));
  }
}

/**
 * REAL inventory from the venue: symbol -> net qty (+long / -short). This is
 * the only inventory signal the skew and room math trust — counting placed
 * orders kept "inventory" at ~0 forever while real positions piled up.
 */
async function syncPositions(api) {
  try {
    const rows = [];
    let after = 0;
    for (let page = 0; page < 5; page += 1) {
      const res = await api.positions({ after, limit: 500 });
      const items = Array.isArray(res) ? res : (res?.items ?? res?.data ?? []);
      if (items.length === 0) break;
      rows.push(...items);
      if (!res?.has_more) break;
      after += items.length;
    }
    const inv = new Map();
    for (const p of rows) {
      const qty = Number(p?.qty);
      if (p?.symbol && Number.isFinite(qty)) inv.set(p.symbol, (inv.get(p.symbol) ?? 0) + qty);
    }
    state.inventory = inv;
  } catch (err) {
    noteRateLimit(err);
    log(`WARN positions: ${err.message}`); // keep last known inventory
  }
}

function equityFromAccount(acct) {
  if (!acct || typeof acct !== 'object') return null;
  const inner = acct.account && typeof acct.account === 'object' ? acct.account : acct;
  for (const k of ['equity', 'account_equity', 'portfolio_value', 'balance', 'cash', 'available_balance']) {
    const v = Number(inner[k]); // venue sends decimal strings — Number() handles them
    if (Number.isFinite(v) && v >= 0) return v;
  }
  return null;
}

// --- one loop tick -----------------------------------------------------------
async function tickOnce(api) {
  // Rate-limit cooldown: skip whole cycles while it is armed.
  const nowMs = Date.now();
  if (nowMs < state.cooldownUntil) {
    if (!state.cooldownLogged) {
      log(`cooldown active — next cycle at ${new Date(state.cooldownUntil).toISOString()}`);
      state.cooldownLogged = true;
    }
    return;
  }
  state.cooldownLogged = false;
  state.ordersThisCycle = 0;

  // Engine 3: UTC day rollover -> reset daily PnL state.
  const today = utcDayKey();
  if (today !== state.utcDay) {
    log(`Engine 3: UTC day rolled ${state.utcDay} -> ${today}; daily PnL state reset`);
    state.utcDay = today;
    state.dailyRealized = 0;
    state.dayStartEquity = state.lastEquity;
    state.haltedLogOnce = false;
  }

  await syncFills(api);
  await syncPositions(api);
  await cancelStaleArbLegs(api);

  // Prune arb dup-guard memory (10 min is plenty at a 20 s interval).
  for (const [eventId, rec] of state.lastArb) {
    if (Date.now() - rec.ts > 600_000) state.lastArb.delete(eventId);
  }

  const acct = await api.account().catch(() => null);
  const equity = equityFromAccount(acct);
  if (equity != null) state.lastEquity = equity;
  if (state.dayStartEquity == null) state.dayStartEquity = equity ?? state.lastEquity;

  const base = state.dayStartEquity ?? 0;
  const eq = equity ?? base + state.dailyRealized; // fall back to realized-only view
  const cb = circuitBreaker({
    dayStartEquity: base,
    equity: eq,
    stopLoss: CFG.dailyStopLoss,
    profitCut: CFG.dailyProfitCut,
  });

  if (cb.halt && !state.haltedLogOnce) {
    log(`Engine 3: daily return ${(cb.dailyReturn * 100).toFixed(2)}% <= ${(CFG.dailyStopLoss * 100).toFixed(2)}% — new positions blocked until next 00:00 UTC`);
    state.haltedLogOnce = true;
  }
  if (cb.sizeFactor < state.lastSizeFactor) {
    log(`Engine 3: daily profit >= ${(CFG.dailyProfitCut * 100).toFixed(2)}% — position sizing cut to 50%`);
  }
  state.lastSizeFactor = cb.sizeFactor;

  // Universe: prediction contracts only, active + tradable + not disputed.
  let instruments = [];
  try {
    const res = await api.instruments({ asset_class: 'prediction', limit: 500 });
    const list = Array.isArray(res) ? res : (res?.items ?? res?.data ?? []);
    instruments = list.filter(
      (it) =>
        isPredictionMarket(it) &&
        it.tradable !== false &&
        it.status === 'active' &&
        it.resolution_status === 'open' &&
        it.close_only !== true,
    );
  } catch (err) {
    noteRateLimit(err);
    log(`WARN instruments: ${err.message}`);
  }

  const quotes = await loadQuotes();
  if (!quotes) {
    if (!state.quotesIdleLogOnce) {
      log('no quote source configured (QUOTES_URL) — the venue sends no market data, engines idle');
      state.quotesIdleLogOnce = true;
    }
    return;
  }

  // Rolling mid history for the trend filter (view limited to MAX_INSTRUMENTS).
  for (const it of instruments.slice(0, CFG.maxInstruments)) {
    const q = quotes.get(it.symbol);
    if (!q) continue;
    const arr = state.midHistory.get(it.symbol) ?? [];
    arr.push({ ts: Date.now(), mid: (Number(q.bid) + Number(q.ask)) / 2 });
    state.midHistory.set(
      it.symbol,
      arr.filter((h) => Date.now() - h.ts <= CFG.mmTrendWindowMs + 60_000),
    );
  }

  // Engine 1 pairs: YES/NO symbols sharing one event_id. ARB RUNS FIRST and
  // owns the order budget; MM only trades with whatever budget is left.
  const byEvent = new Map();
  for (const it of instruments.slice(0, CFG.maxInstruments)) {
    if (!it.event_id || !it.outcome_side) continue;
    if (!byEvent.has(it.event_id)) byEvent.set(it.event_id, {});
    byEvent.get(it.event_id)[it.outcome_side.toLowerCase()] = it;
  }
  for (const [eventId, pair] of byEvent.entries()) {
    if (!pair.yes || !pair.no) continue;
    try {
      await runArbitrage(api, { eventId, yes: pair.yes, no: pair.no }, cb, quotes);
    } catch (err) {
      noteRateLimit(err);
      log(`WARN arb ${eventId}: ${err.message}`);
    }
  }

  // Engine 2 only when there is budget for a full two-sided quote.
  if (budgetLeft() >= 2) {
    for (const it of instruments.slice(0, CFG.maxInstruments)) {
      try {
        await runMarketMaking(api, it, cb, quotes);
      } catch (err) {
        noteRateLimit(err);
        log(`WARN mm ${it.symbol}: ${err.message}`);
      }
    }
  }

  const gates = Object.entries(state.stats.mmGates)
    .map(([k, v]) => `${k}=${v}`)
    .join(' ');
  log(`tick: orders=${state.ordersThisCycle}/${CFG.maxOrdersPerCycle} skipped_dup(mm=${state.stats.mmSkippedDup}, arb=${state.stats.arbSkippedDup}) stale(mm=${state.stats.mmSkippedStale}, arb=${state.stats.arbSkippedStale}) mm_gates[${gates}] placed_total=${state.stats.ordersPlaced} arb_legs_cancelled=${state.stats.arbLegsCancelled} rate_limited=${state.stats.rateLimited}`);
}

async function shutdownAll(api) {
  for (const symbol of [...state.openQuotes.keys()]) {
    try {
      await cancelQuotes(api, symbol);
    } catch {
      // best effort on shutdown
    }
  }
  // Also pull any arb legs still resting.
  for (const [coid, leg] of state.arbLegs) {
    try {
      await api.cancelOrder(leg.orderId ?? coid);
    } catch {
      // best effort on shutdown
    }
  }
}

async function main() {
  state.commit8 = resolveCommit8(process.env.PREDICTED_COMMIT8);
  const apiKey = getApiKey(); // from .env / process.env — never hardcoded
  const api = new PredictedApi({ apiKey });

  log(`bot start: commit8=${state.commit8} base=${api.baseUrl} engines=arb(priority)+mm+breaker interval=${CFG.intervalMs}ms`);
  log(`rate hygiene: max ${CFG.maxOrdersPerCycle} orders/cycle, cooldown ${CFG.cooldownMs}ms on 429/503, requote threshold mm=${CFG.mmRequoteTicks}t arb=${CFG.arbRequoteTicks}t`);
  log(`arb: threshold ${CFG.arbThreshold} edge>=${CFG.minArbEdge} spend<=${CFG.maxArbSpendPerMarket}/market pairs<=${CFG.maxArbPairsPerMarket} leg ttl ${CFG.arbOrderTtlMs}ms quotes<=${CFG.arbMaxQuoteAgeMs}ms old`);
  log(`mm: spread ${CFG.mmMinSpreadTicks}-${CFG.mmMaxSpreadTicks}t base ${CFG.mmBaseSize} skew ${CFG.mmSkewTicks}t fill-cooldown ${CFG.mmFillCooldownMs}ms cap ${CFG.mmMaxFillsPerHour}/h flow<${CFG.mmFlowMaxMinorityRatio} minority trend>=${CFG.mmTrendSkipTicks}t/${CFG.mmTrendWindowMs / 1000}s quotes<=${CFG.mmMaxQuoteAgeMs}ms old`);
  log(`risk: daily stop ${CFG.dailyStopLoss}, profit cut ${CFG.dailyProfitCut}, maxInventory ${CFG.maxInventory} (real positions), notional cap ${CFG.maxNotionalPerOrder}`);
  log(`tagging: every live order = mf1.${state.commit8}.<n>; purity: prediction contracts only`);

  let running = false;
  const loop = async () => {
    if (running) return;
    running = true;
    try {
      await tickOnce(api);
    } catch (err) {
      log(`ERROR tick: ${err.message}`);
    } finally {
      running = false;
    }
  };

  await loop(); // first pass immediately
  const timer = setInterval(loop, CFG.intervalMs);

  const shutdown = (sig) => {
    log(`${sig} received — cancelling quotes and exiting`);
    clearInterval(timer);
    shutdownAll(api).finally(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(`fatal: ${err.message}`);
  process.exit(1);
});
