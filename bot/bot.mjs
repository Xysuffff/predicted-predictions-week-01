#!/usr/bin/env node
// bot/bot.mjs — live trading bot for predicted.gg (paper trading venue).
//
// Venue facts (verified against the live API + /docs, 2026-12-27):
//   * Base https://predicted.gg; auth `Bearer <key>`; ALL amounts/prices are
//     decimal strings; order fields are exactly { client_order_id, symbol,
//     asset_class, side, qty|notional, type, limit_price, time_in_force }.
//   * Prediction contracts trade as per-outcome SYMBOLS sharing one event_id
//     (e.g. ..._YES.POLYMARKET / ..._NO.POLYMARKET).
//   * The venue sends NO market data (no orderbook endpoint) — quotes come
//     from QUOTES_URL (bring your own): a JSON endpoint mapping
//     symbol -> {bid, ask, size?}. Without it the engines stay idle.
//
// Engines (pure logic lives in lib/engines.mjs):
//   1. Sum-to-1 arbitrage  — buy YES+NO when ask(YES) + ask(NO) < 0.99
//   2. Micro market making — two-sided limit quotes in medium-liquidity books
//                            (spread >= 3-5 ticks) with inventory skew so net
//                            exposure stays small
//   3. Daily UTC breaker   — PnL state resets at 00:00 UTC; NO new positions
//                            once daily drawdown <= -1.5%; sizing cut 50% at
//                            daily profit >= +4%
//
// Hard rules enforced in this file:
//   * Prediction market contracts ONLY — asset_class is checked when building
//     the universe AND again inside the order path (purity guard).
//   * Every live order is tagged client_order_id = mf1.<commit8>.<n>.
//   * PREDICTED_API_KEY is read from .env — never hardcoded, never logged.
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
  isPredictionMarket,
} from '../lib/engines.mjs';

// --- configuration (env-overridable, all optional except the key) -----------
const envStr = (k, d) => {
  const v = process.env[k];
  return v == null || v === '' ? d : v;
};
const envNum = (k, d) => {
  const v = Number(process.env[k]);
  return Number.isFinite(v) ? v : d;
};

const CFG = {
  intervalMs: envNum('BOT_INTERVAL_MS', 5000),
  maxInstruments: envNum('MAX_INSTRUMENTS', 20),
  tick: envNum('TICK', 0.01),
  quotesUrl: envStr('QUOTES_URL', ''), // bring-your-own quote feed (venue sends none)
  // Engine 1
  arbThreshold: envNum('ARB_THRESHOLD', 0.99),
  minArbEdge: envNum('MIN_ARB_EDGE', 0.002),
  maxArbSpendPerMarket: envNum('MAX_ARB_SPEND_PER_MARKET', 5),
  // Engine 2
  mmMinSpreadTicks: envNum('MM_MIN_SPREAD_TICKS', 3),
  mmMaxSpreadTicks: envNum('MM_MAX_SPREAD_TICKS', 50),
  mmBaseSize: envNum('MM_BASE_SIZE', 5),
  mmSkewTicks: envNum('MM_SKEW_TICKS', 2),
  // Risk
  maxInventory: envNum('MAX_INVENTORY', 50), // max net contracts per symbol
  maxNotionalPerOrder: envNum('MAX_NOTIONAL_PER_ORDER', 10),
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
  inventory: new Map(), // symbol -> net contracts (+long / -short)
  seenFills: new Set(),
  utcDay: utcDayKey(),
  dayStartEquity: null,
  lastEquity: null,
  dailyRealized: 0,
  haltedLogOnce: false,
  quotesIdleLogOnce: false,
  lastSizeFactor: 1,
};

function nextClientId() {
  state.seq += 1;
  return liveClientId(state.commit8, state.seq);
}

function invOf(symbol) {
  let inv = state.inventory.get(symbol);
  if (inv == null) {
    inv = 0;
    state.inventory.set(symbol, inv);
  }
  return inv;
}

/** Track inventory from our own accepted orders (fills only update PnL). */
function applyToInventory(symbol, side, qty) {
  const sign = String(side).toLowerCase() === 'buy' ? 1 : -1;
  state.inventory.set(symbol, invOf(symbol) + sign * (Number(qty) || 0));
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
 * {symbol, bid, ask, size?} rows or an object { "<symbol>": {bid, ask, size?} }.
 * Returns a Map(symbol -> {bid, ask, size}) or null when unconfigured/failed.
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
      map.set(q.symbol, { bid, ask, size: Number(q.size) || 1000 });
    }
    return map;
  } catch (err) {
    log(`WARN quotes: ${err.message}`);
    return null;
  }
}

/**
 * Place one live order on a prediction contract symbol. Enforces, in order:
 * asset-class purity guard, notional cap, bounty tagging (mf1.<commit8>.<n>),
 * venue field contract (decimal-string amounts, no unnamed fields).
 */
async function placeLiveOrder(api, instrument, { side, price, size }) {
  if (instrument?.asset_class !== 'prediction') {
    throw new Error(`purity guard: refusing non-prediction instrument ${instrument?.symbol ?? '?'}`);
  }
  const increment = Number(instrument.price_increment) || CFG.tick;
  const qtyIncrement = Number(instrument.qty_increment) || increment;
  const minQty = Number(instrument.min_qty) || 1;
  const px = roundToTick(price, increment);
  let qty = Math.max(minQty, Number((Math.round(size / qtyIncrement) * qtyIncrement).toFixed(6)));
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
  applyToInventory(instrument.symbol, side, qty);
  return { resp, clientOrderId, orderId, payload };
}

async function cancelQuotes(api, symbol) {
  const quotes = state.openQuotes.get(symbol);
  if (!quotes || quotes.length === 0) return;
  for (const q of quotes) {
    try {
      await api.cancelOrder(q.orderId ?? q.clientOrderId);
    } catch (err) {
      if (err?.status !== 404) log(`WARN cancel ${q.clientOrderId}: ${err.message}`);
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

  const signal = detectSumToOneArb(bookFromQuote(qy), bookFromQuote(qn), {
    threshold: CFG.arbThreshold,
    minEdge: CFG.minArbEdge,
  });
  if (!signal.arb) return;

  const budgetPairs = Math.floor(CFG.maxArbSpendPerMarket / Math.max(signal.cost, CFG.tick * 2));
  const room = CFG.maxInventory - Math.abs(invOf(pair.yes.symbol) - invOf(pair.no.symbol));
  let pairs = Math.min(Math.floor(signal.sizeYes ?? 0), Math.floor(signal.sizeNo ?? 0), budgetPairs, Math.floor(room));
  pairs = Math.max(pairs, 0);
  if (pairs < 1) {
    log(`ARB ${pair.eventId}: edge ${(signal.edge * 100).toFixed(2)}% but size 0 (budget/limits)`);
    return;
  }
  log(`ARB ${pair.eventId}: ask(YES)=${signal.askYes} ask(NO)=${signal.askNo} cost=${signal.cost} edge=${(signal.edge * 100).toFixed(2)}% -> buying ${pairs} pair(s)`);
  await placeLiveOrder(api, pair.yes, { side: 'buy', price: signal.askYes, size: pairs });
  await placeLiveOrder(api, pair.no, { side: 'buy', price: signal.askNo, size: pairs });
}

// --- Engine 2: micro market making with inventory skew ----------------------
async function runMarketMaking(api, instrument, cb, quotes) {
  const symbol = instrument.symbol;
  const q = quotes.get(symbol);
  if (!q) return;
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

  const directional = invOf(symbol); // + = long this contract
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

  // Replace stale quotes every cycle (cancel-then-place).
  await cancelQuotes(api, symbol);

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

  const orders = [];
  if (bidSize >= 1) orders.push({ side: 'buy', price: q2.bid, size: bidSize });
  if (askSize >= 1) orders.push({ side: 'sell', price: q2.ask, size: askSize });
  if (orders.length === 0) return;

  const placed = [];
  for (const o of orders) {
    try {
      const { resp, clientOrderId, orderId } = await placeLiveOrder(api, instrument, o);
      placed.push({ clientOrderId: resp?.order?.client_order_id ?? clientOrderId, orderId });
    } catch (err) {
      log(`WARN MM ${symbol}: ${err.message}`);
    }
  }
  state.openQuotes.set(symbol, placed);
}

// --- Engine 3 support: fills -> realized PnL (best effort) -------------------
async function syncFills(api) {
  let res;
  try {
    res = await api.fills({ after: 0, limit: 100 });
  } catch {
    return; // fills are best-effort; breaker still works off equity
  }
  const rows = Array.isArray(res) ? res : (res?.items ?? res?.fills ?? res?.data ?? []);
  for (const f of rows) {
    const fid = String(
      f.fill_id ?? f.id ?? `${f.client_order_id ?? ''}:${f.price ?? ''}:${f.qty ?? ''}:${f.created_at ?? ''}`,
    );
    if (state.seenFills.has(fid)) continue;
    state.seenFills.add(fid);
    // Only count PnL stamped on the current UTC day (day resets at 00:00 UTC).
    const ts = f.created_at ?? f.filled_at;
    if (ts && !String(ts).startsWith(state.utcDay)) continue;
    const pnl = Number(f.realized_pnl ?? f.pnl ?? 0);
    if (Number.isFinite(pnl)) state.dailyRealized += pnl;
  }
  if (state.seenFills.size > 20_000) {
    state.seenFills = new Set(Array.from(state.seenFills).slice(-10_000));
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

  // Engine 1 pairs: YES/NO symbols sharing one event_id.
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
      log(`WARN arb ${eventId}: ${err.message}`);
    }
  }

  for (const it of instruments.slice(0, CFG.maxInstruments)) {
    try {
      await runMarketMaking(api, it, cb, quotes);
    } catch (err) {
      log(`WARN mm ${it.symbol}: ${err.message}`);
    }
  }
}

async function shutdownAll(api) {
  for (const symbol of [...state.openQuotes.keys()]) {
    try {
      await cancelQuotes(api, symbol);
    } catch {
      // best effort on shutdown
    }
  }
}

async function main() {
  state.commit8 = resolveCommit8(process.env.PREDICTED_COMMIT8);
  const apiKey = getApiKey(); // from .env / process.env — never hardcoded
  const api = new PredictedApi({ apiKey });

  log(`bot start: commit8=${state.commit8} base=${api.baseUrl} engines=arb+mm+breaker interval=${CFG.intervalMs}ms`);
  log(`risk: daily stop ${CFG.dailyStopLoss}, profit cut ${CFG.dailyProfitCut}, maxInventory ${CFG.maxInventory}, notional cap ${CFG.maxNotionalPerOrder}`);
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
