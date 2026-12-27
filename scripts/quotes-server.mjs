#!/usr/bin/env node
// scripts/quotes-server.mjs — local external quote feed for bot/bot.mjs.
//
// predicted.gg sends NO market data, so the bot consumes QUOTES_URL. This
// adapter bridges public Polymarket data to that endpoint:
//
//   1. Universe: GET https://predicted.gg/v1/instruments?asset_class=prediction
//      (POLYMARKET venue, active + tradable + open + not close_only).
//   2. Match: each instrument's `name` (market question) is matched against the
//      public Gamma API (https://gamma-api.polymarket.com/markets) to find the
//      Polymarket market and its per-outcome `clobTokenIds`.
//   3. Prices: the public CLOB API (https://clob.polymarket.com/book?token_id=)
//      is polled per matched token for a real-time orderbook; best bid/ask and
//      the thin side of the best level become the quote.
//
// Served endpoints (default http://127.0.0.1:8787):
//   GET /quotes   -> {"quotes":[{"symbol","bid","ask","size","source","age_ms"}],
//                     "count","universe","matched","generated_at"}
//                    — exactly the shape bot/bot.mjs loadQuotes() parses.
//   GET /health   -> stats, uptime, refresh timestamps, error counters.
//
// Config via env (all optional): QUOTES_PORT (8787), QUOTES_BIND (127.0.0.1),
// UNIVERSE_REFRESH_MS (60000), MATCH_REFRESH_MS (300000), PRICE_REFRESH_MS (5000),
// MATCH_CONCURRENCY (4), CLOB_CONCURRENCY (3), PREDICTED_API_BASE, GAMMA_BASE,
// CLOB_BASE. PREDICTED_API_KEY is read from .env only if the instruments
// endpoint requires auth — never hardcoded, never logged.
//
// IMPORTANT: bid/ask come ONLY from the live CLOB orderbook. Gamma's
// outcomePrices are cached for diagnostics but never served as bid/ask (a
// fabricated spread could produce false arbitrage signals in the bot).
//
// Node >= 22, ESM, zero external dependencies. Writes nothing to disk —
// PREDICTED.json is never touched by this server.

import { createServer } from 'node:http';
import { getApiKey } from '../lib/env.mjs';
import { bestAsk, bestBid, sizeAtBestAsk, sizeAtBestBid } from '../lib/util.mjs';

const CFG = {
  port: Number(process.env.QUOTES_PORT) || 8787,
  host: process.env.QUOTES_BIND || '127.0.0.1',
  predictedBase: (process.env.PREDICTED_API_BASE || 'https://predicted.gg').replace(/\/+$/, ''),
  gammaBase: (process.env.GAMMA_BASE || 'https://gamma-api.polymarket.com').replace(/\/+$/, ''),
  clobBase: (process.env.CLOB_BASE || 'https://clob.polymarket.com').replace(/\/+$/, ''),
  universeRefreshMs: Number(process.env.UNIVERSE_REFRESH_MS) || 60_000,
  matchRefreshMs: Number(process.env.MATCH_REFRESH_MS) || 300_000,
  priceRefreshMs: Number(process.env.PRICE_REFRESH_MS) || 5_000,
  matchConcurrency: Number(process.env.MATCH_CONCURRENCY) || 4,
  clobConcurrency: Number(process.env.CLOB_CONCURRENCY) || 3,
  timeoutMs: 10_000,
};

function log(msg) {
  console.log(`[${new Date().toISOString()}] [quotes] ${msg}`);
}

const state = {
  universe: new Map(), // symbol -> predicted.gg instrument
  matched: new Map(), // symbol -> {tokenId, question, conditionId, outcomeSide}
  quotes: new Map(), // symbol -> {bid, ask, size, source, ts}
  universeAt: 0,
  matchAt: 0,
  priceAt: 0,
  startedAt: Date.now(),
  errors: { universe: 0, gamma: 0, clob: 0 },
};

/** Auth key from .env only if needed; never printed. Returns '' when absent. */
function apiKeySafe() {
  try {
    return getApiKey();
  } catch {
    return '';
  }
}

async function fetchJson(url, { headers = {} } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CFG.timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { accept: 'application/json', ...headers },
      signal: ctrl.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status} ${url.split('?')[0]}: ${text.slice(0, 160)}`);
    return text ? JSON.parse(text) : {};
  } finally {
    clearTimeout(timer);
  }
}

/** Gamma fields arrive either as real arrays or JSON-encoded strings. */
function parseMaybeJsonArray(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') {
    try {
      const p = JSON.parse(v);
      return Array.isArray(p) ? p : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** Normalize a market question for matching across venues. */
const norm = (s) =>
  String(s ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[?.!]+$/, '')
    .trim();

// --- 1. universe from predicted.gg -------------------------------------------
async function refreshUniverse() {
  try {
    const key = apiKeySafe();
    const headers = key ? { authorization: `Bearer ${key}` } : {};
    const universe = new Map();
    let offset = 0;
    for (let page = 0; page < 4; page += 1) {
      const res = await fetchJson(
        `${CFG.predictedBase}/v1/instruments?asset_class=prediction&limit=500&offset=${offset}`,
        { headers },
      );
      const items = Array.isArray(res) ? res : (res.items ?? res.data ?? []);
      for (const it of items) {
        if (it.venue !== 'POLYMARKET') continue;
        if (it.asset_class !== 'prediction') continue;
        if (it.tradable === false || it.status !== 'active') continue;
        if (it.resolution_status !== 'open' || it.close_only === true) continue;
        universe.set(it.symbol, it);
      }
      if (!res.has_more || items.length === 0) break;
      offset += items.length;
    }
    state.universe = universe;
    state.universeAt = Date.now();
    log(`universe: ${universe.size} POLYMARKET prediction instruments`);
  } catch (err) {
    state.errors.universe += 1;
    log(`ERROR universe: ${err.message}`);
  }
}

// --- 2. match universe questions to Gamma markets -----------------------------
// Targeted per-question search (no pagination caps): /public-search?q=<question>
// returns events[].markets[]; the market whose question matches the universe
// instrument's name exactly carries outcomes + clobTokenIds.
async function refreshMatches() {
  try {
    const byQuestion = new Map(); // normQuestion -> instruments sharing it (YES + NO)
    for (const it of state.universe.values()) {
      const q = norm(it.name);
      if (!q) continue;
      if (!byQuestion.has(q)) byQuestion.set(q, []);
      byQuestion.get(q).push(it);
    }

    const matched = new Map();
    const missing = [];
    await mapLimit([...byQuestion.keys()], CFG.matchConcurrency, async (q) => {
      try {
        const d = await fetchJson(
          `${CFG.gammaBase}/public-search?q=${encodeURIComponent(q)}&limit_per_type=10`,
        );
        const events = Array.isArray(d?.events) ? d.events : [];
        for (const ev of events) {
          let foundMarket = false;
          for (const mk of ev.markets ?? []) {
            if (norm(mk?.question) !== q) continue;
            const outcomes = parseMaybeJsonArray(mk.outcomes)?.map((o) => String(o).toLowerCase()) ?? [];
            const tokenIds = parseMaybeJsonArray(mk.clobTokenIds)?.map(String) ?? [];
            for (const it of byQuestion.get(q)) {
              const idx = outcomes.findIndex((o) => o === String(it.outcome_side).toLowerCase());
              const tokenId = idx >= 0 ? tokenIds[idx] : null;
              if (!tokenId) continue;
              matched.set(it.symbol, {
                tokenId,
                question: mk.question,
                conditionId: mk.conditionId ?? null,
                outcomeSide: it.outcome_side,
              });
            }
            foundMarket = true;
            break; // exact question matched in this event
          }
          if (foundMarket) return;
        }
        missing.push(q);
      } catch {
        state.errors.gamma += 1;
        missing.push(q);
      }
    });

    state.matched = matched;
    state.matchAt = Date.now();
    log(`matched: ${matched.size}/${state.universe.size} instruments (${missing.length} unmatched questions)`);
    if (missing.length > 0) log(`  unmatched: ${missing.slice(0, 5).join(' | ')}${missing.length > 5 ? ' ...' : ''}`);
  } catch (err) {
    state.errors.gamma += 1;
    log(`ERROR gamma match: ${err.message}`);
  }
}

// --- 3. real-time CLOB orderbooks -> quotes -----------------------------------
function numericLevels(raw) {
  if (!Array.isArray(raw)) return [];
  const levels = [];
  for (const l of raw) {
    const price = Number(l?.price);
    const size = Number(l?.size);
    if (Number.isFinite(price) && Number.isFinite(size) && price > 0 && size > 0) {
      levels.push({ price, size });
    }
  }
  return levels;
}

async function fetchQuote(symbol, info) {
  const book = await fetchJson(`${CFG.clobBase}/book?token_id=${encodeURIComponent(info.tokenId)}`);
  const b = { bids: numericLevels(book?.bids), asks: numericLevels(book?.asks) };
  const bid = bestBid(b);
  const ask = bestAsk(b);
  if (bid == null || ask == null) return null; // empty side: no honest two-sided quote
  if (!(bid > 0 && ask < 1 && ask >= bid)) return null; // crossed/invalid: skip
  const size = Math.min(sizeAtBestBid(b), sizeAtBestAsk(b));
  return { symbol, quote: { bid, ask, size, source: 'clob', ts: Date.now() } };
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length || 1)) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

async function refreshPrices() {
  const symbols = [...state.matched.keys()];
  if (symbols.length === 0) return;
  try {
    const results = await mapLimit(symbols, CFG.clobConcurrency, async (symbol) => {
      try {
        return await fetchQuote(symbol, state.matched.get(symbol));
      } catch {
        state.errors.clob += 1;
        return null; // keep previous quote (age_ms in payload shows staleness)
      }
    });
    let fresh = 0;
    for (const r of results) {
      if (r) {
        state.quotes.set(r.symbol, r.quote);
        fresh += 1;
      }
    }
    state.priceAt = Date.now();
    if (fresh > 0) log(`prices: ${state.quotes.size} quotes served (${fresh} fresh this pass)`);
  } catch (err) {
    state.errors.clob += 1;
    log(`ERROR prices: ${err.message}`);
  }
}

// --- HTTP server --------------------------------------------------------------
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

const server = createServer((req, res) => {
  const path = (req.url ?? '/').split('?')[0];
  if (path === '/quotes') {
    const now = Date.now();
    const quotes = [...state.quotes.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([symbol, q]) => ({
        symbol,
        bid: q.bid,
        ask: q.ask,
        size: q.size,
        source: q.source,
        age_ms: now - q.ts,
      }));
    sendJson(res, 200, {
      quotes,
      count: quotes.length,
      universe: state.universe.size,
      matched: state.matched.size,
      generated_at: new Date().toISOString(),
    });
    return;
  }
  if (path === '/health') {
    sendJson(res, 200, {
      ok: true,
      uptime_s: Math.round((Date.now() - state.startedAt) / 1000),
      universe: state.universe.size,
      matched: state.matched.size,
      quotes: state.quotes.size,
      universe_at: state.universeAt ? new Date(state.universeAt).toISOString() : null,
      match_at: state.matchAt ? new Date(state.matchAt).toISOString() : null,
      price_at: state.priceAt ? new Date(state.priceAt).toISOString() : null,
      errors: state.errors,
    });
    return;
  }
  sendJson(res, 404, { error: 'not found', routes: ['/quotes', '/health'] });
});

// --- scheduling ----------------------------------------------------------------
function every(ms, fn) {
  const tick = async () => {
    try {
      await fn();
    } finally {
      setTimeout(tick, ms).unref?.();
    }
  };
  setTimeout(tick, ms).unref?.(); // first run delayed — main() already runs once at startup
}

async function main() {
  server.listen(CFG.port, CFG.host, () => {
    log(`serving http://${CFG.host}:${CFG.port}/quotes (universe ${CFG.universeRefreshMs}ms, match ${CFG.matchRefreshMs}ms, prices ${CFG.priceRefreshMs}ms)`);
  });
  await refreshUniverse();
  await refreshMatches();
  await refreshPrices();
  every(CFG.universeRefreshMs, refreshUniverse);
  every(CFG.matchRefreshMs, refreshMatches);
  every(CFG.priceRefreshMs, refreshPrices);
}

main().catch((err) => {
  console.error(`[quotes] fatal: ${err.message}`);
  process.exit(1);
});
