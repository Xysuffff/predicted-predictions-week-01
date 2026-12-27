#!/usr/bin/env node
// bot/bot.mjs — live trading bot for api.predicted.gg.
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
//   * Prediction market contracts ONLY — isPredictionMarket() is checked when
//     building the universe AND again inside the order path (purity guard).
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
const envBool = (k, d) => {
  const v = process.env[k];
  return v == null || v === '' ? d : ['1', 'true', 'yes'].includes(String(v).toLowerCase());
};

const CFG = {
  intervalMs: envNum('BOT_INTERVAL_MS', 5000),
  maxMarkets: envNum('MAX_MARKETS', 20),
  tick: envNum('TICK', 0.01),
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
  maxInventory: envNum('MAX_INVENTORY', 50), // max |YES - NO| contracts per market
  maxNotionalPerOrder: envNum('MAX_NOTIONAL_PER_ORDER', 10),
  dailyStopLoss: envNum('DAILY_STOP_LOSS', -0.015),
  dailyProfitCut: envNum('DAILY_PROFIT_CUT', 0.04),
  // Purity: when true, markets the API leaves untagged are treated tradable
  allowUntaggedMarkets: envBool('ALLOW_UNTAGGED_MARKETS', false),
};

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

const state = {
  commit8: '00000000',
  seq: 0,
  openQuotes: new Map(), // marketId -> [{clientOrderId, price, side}]
  inventory: new Map(), // marketId -> { YES: netContracts, NO: netContracts }
  seenFills: new Set(),
  utcDay: utcDayKey(),
  dayStartEquity: null,
  lastEquity: null,
  dailyRealized: 0,
  haltedLogOnce: false,
  lastSizeFactor: 1,
};

const marketIdOf = (m) => m?.id ?? m?.market_id ?? '?';

function nextClientId() {
  state.seq += 1;
  return liveClientId(state.commit8, state.seq);
}

function invOf(id) {
  let inv = state.inventory.get(id);
  if (!inv) {
    inv = { YES: 0, NO: 0 };
    state.inventory.set(id, inv);
  }
  return inv;
}

function netExposure(id) {
  const inv = invOf(id);
  return Math.abs(inv.YES - inv.NO);
}

/** Track inventory from our own accepted orders (fills only update PnL). */
function applyToInventory(id, outcome, side, size) {
  const inv = invOf(id);
  const s = Number(size) || 0;
  const sign = String(side).toLowerCase() === 'buy' ? 1 : -1;
  if (outcome === 'NO') inv.NO += sign * s;
  else inv.YES += sign * s;
}

/**
 * Place one live order. Enforces, in order: asset-class purity guard,
 * notional cap, bounty tagging (mf1.<commit8>.<n>).
 */
async function placeLiveOrder(api, market, { outcome, side, price, size }) {
  if (!isPredictionMarket(market, { allowUntagged: CFG.allowUntaggedMarkets })) {
    throw new Error(`purity guard: refusing non-prediction market ${marketIdOf(market)}`);
  }
  const notional = price * size;
  if (notional > CFG.maxNotionalPerOrder) {
    throw new Error(`notional cap: ${notional.toFixed(4)} > ${CFG.maxNotionalPerOrder}`);
  }
  const clientOrderId = nextClientId();
  const payload = {
    market_id: marketIdOf(market),
    outcome,
    side,
    type: 'limit',
    time_in_force: 'gtc',
    price: Number(price.toFixed(6)),
    size: Math.max(1, Math.round(size)),
    client_order_id: clientOrderId, // bounty tag: mf1.<commit8>.<n>
  };
  const resp = await api.placeOrder(payload);
  log(`ORDER ${clientOrderId} ${side} ${payload.size} ${outcome} @ ${payload.price} on ${payload.market_id} -> ${resp?.status ?? 'sent'}`);
  applyToInventory(payload.market_id, outcome, side, payload.size);
  return { resp, clientOrderId, payload };
}

async function cancelQuotes(api, id) {
  const quotes = state.openQuotes.get(id);
  if (!quotes || quotes.length === 0) return;
  for (const q of quotes) {
    try {
      await api.cancelOrder(q.clientOrderId);
    } catch (err) {
      if (err?.status !== 404) log(`WARN cancel ${q.clientOrderId}: ${err.message}`);
    }
  }
  state.openQuotes.set(id, []);
}

// --- Engine 1: sum-to-1 arbitrage -------------------------------------------
async function runArbitrage(api, market, cb) {
  if (!cb.allowNew) return; // Engine 3: no new exposure while halted
  const id = marketIdOf(market);
  const [bookYes, bookNo] = await Promise.all([
    api.orderbook(id, 'YES'),
    api.orderbook(id, 'NO'),
  ]);
  const signal = detectSumToOneArb(bookYes, bookNo, {
    threshold: CFG.arbThreshold,
    minEdge: CFG.minArbEdge,
  });
  if (!signal.arb) return;

  const sizeAtYes = Math.floor(signal.sizeYes ?? 0);
  const sizeAtNo = Math.floor(signal.sizeNo ?? 0);
  const budgetPairs = Math.floor(CFG.maxArbSpendPerMarket / Math.max(signal.cost, CFG.tick * 2));
  const room = CFG.maxInventory - netExposure(id);
  let pairs = Math.min(sizeAtYes, sizeAtNo, budgetPairs, Math.floor(room));
  pairs = Math.max(pairs, 0);
  if (pairs < 1) {
    log(`ARB ${id}: edge ${(signal.edge * 100).toFixed(2)}% but size 0 (budget/limits)`);
    return;
  }
  log(`ARB ${id}: ask(YES)=${signal.askYes} ask(NO)=${signal.askNo} cost=${signal.cost} edge=${(signal.edge * 100).toFixed(2)}% -> buying ${pairs} pair(s)`);
  await placeLiveOrder(api, market, { outcome: 'YES', side: 'buy', price: signal.askYes, size: pairs });
  await placeLiveOrder(api, market, { outcome: 'NO', side: 'buy', price: signal.askNo, size: pairs });
}

// --- Engine 2: micro market making with inventory skew ----------------------
async function runMarketMaking(api, market, cb) {
  const id = marketIdOf(market);
  const book = await api.orderbook(id, 'YES');
  const bb = bestBid(book);
  const ba = bestAsk(book);
  if (
    !isMarketMakingCandidate({
      bestBidPrice: bb,
      bestAskPrice: ba,
      tick: CFG.tick,
      minSpreadTicks: CFG.mmMinSpreadTicks,
      maxSpreadTicks: CFG.mmMaxSpreadTicks,
    })
  ) {
    return;
  }

  const directional = invOf(id).YES - invOf(id).NO; // + = long YES
  const q = computeQuotes({
    bestBidPrice: bb,
    bestAskPrice: ba,
    tick: CFG.tick,
    inventory: directional,
    maxInventory: CFG.maxInventory,
    baseSize: CFG.mmBaseSize,
    skewTicks: CFG.mmSkewTicks,
  });
  if (!q) return;

  // Replace stale quotes every cycle (cancel-then-place).
  await cancelQuotes(api, id);

  const roomToBuy = Math.max(0, CFG.maxInventory - directional);
  const roomToSell = Math.max(0, CFG.maxInventory + directional);
  let bidSize = Math.min(Math.floor(q.bidSize * cb.sizeFactor), Math.floor(roomToBuy));
  let askSize = Math.min(Math.floor(q.askSize * cb.sizeFactor), Math.floor(roomToSell));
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
  if (bidSize >= 1) orders.push({ outcome: 'YES', side: 'buy', price: q.bid, size: bidSize });
  if (askSize >= 1) orders.push({ outcome: 'YES', side: 'sell', price: q.ask, size: askSize });
  if (orders.length === 0) return;

  const placed = [];
  for (const o of orders) {
    try {
      const { resp, clientOrderId } = await placeLiveOrder(api, market, o);
      placed.push({ clientOrderId: resp?.client_order_id ?? clientOrderId, price: o.price, side: o.side });
    } catch (err) {
      log(`WARN MM ${id}: ${err.message}`);
    }
  }
  state.openQuotes.set(id, placed);
}

// --- Engine 3 support: fills -> realized PnL (best effort) -------------------
async function syncFills(api) {
  let res;
  try {
    res = await api.fills({ limit: 100 });
  } catch {
    return; // fills are best-effort; breaker still works off equity
  }
  const rows = Array.isArray(res) ? res : (res?.fills ?? res?.data ?? []);
  for (const f of rows) {
    const fid = String(
      f.fill_id ?? f.id ?? `${f.client_order_id ?? ''}:${f.price ?? ''}:${f.size ?? ''}:${f.created_at ?? ''}`,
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
    const v = Number(inner[k]);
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

  // Universe: prediction market contracts ONLY (asset-class purity).
  let markets = [];
  try {
    const res = await api.markets({ status: 'open', limit: CFG.maxMarkets });
    const list = Array.isArray(res) ? res : (res?.markets ?? res?.data ?? []);
    markets = list.filter((m) => isPredictionMarket(m, { allowUntagged: CFG.allowUntaggedMarkets }));
  } catch (err) {
    log(`WARN markets: ${err.message}`);
  }

  for (const m of markets.slice(0, CFG.maxMarkets)) {
    try {
      await runArbitrage(api, m, cb);
    } catch (err) {
      log(`WARN arb ${marketIdOf(m)}: ${err.message}`);
    }
  }
  for (const m of markets.slice(0, CFG.maxMarkets)) {
    try {
      await runMarketMaking(api, m, cb);
    } catch (err) {
      log(`WARN mm ${marketIdOf(m)}: ${err.message}`);
    }
  }
}

async function shutdownAll(api) {
  for (const id of [...state.openQuotes.keys()]) {
    try {
      await cancelQuotes(api, id);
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
