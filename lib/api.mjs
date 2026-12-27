// lib/api.mjs — zero-dependency REST client for predicted.gg.
//
// Contract verified against the live venue (openapi.json + /docs, 2026-12-27):
//   * Base URL is https://predicted.gg (NOT api.predicted.gg).
//   * Auth: `Authorization: Bearer <key>` on every authenticated call.
//   * All amounts/prices are DECIMAL STRINGS ("0.01"), never JSON numbers —
//     callers build payloads accordingly; this layer stays generic.
//   * Order payload fields: client_order_id (idempotency key, 1-64 chars of
//     [A-Za-z0-9._:-]), symbol, asset_class, side, qty|notional, type,
//     limit_price|stop_price, time_in_force ('day'|'gtc'), optional
//     position_effect / extended_hours. Any unnamed field is refused.
//   * The venue sends NO market data (no orderbook endpoint) — bring your own
//     quotes. GET /v1/instruments lists tradable symbols (static data only).
//   * Rate limit: 60 orders/min per key; on 429/503 honour Retry-After.
//
// Node >= 22 ships global fetch; no external packages are used.

export const DEFAULT_BASE_URL = 'https://predicted.gg';

export const ENDPOINTS = {
  status: '/v1/status',
  instruments: '/v1/instruments',
  instrument: (symbol) => `/v1/instruments/${encodeURIComponent(symbol)}`,
  account: '/v1/account',
  positions: '/v1/positions',
  fills: '/v1/fills',
  orders: '/v1/orders',
  order: (id) => `/v1/orders/${encodeURIComponent(id)}`,
};

export class ApiError extends Error {
  constructor(status, path, bodyText, retryAfterMs = null) {
    super(`predicted API ${status} on ${path}`);
    this.name = 'ApiError';
    this.status = status;
    this.path = path;
    this.retryAfterMs = retryAfterMs; // from the Retry-After header, in ms (429/503)
    this.body = typeof bodyText === 'string' && bodyText.length > 500
      ? `${bodyText.slice(0, 500)}...`
      : String(bodyText ?? '');
  }
}

export class PredictedApi {
  /**
   * @param {object} opts
   * @param {string} opts.apiKey  PREDICTED_API_KEY (from .env — never hardcoded)
   * @param {string} [opts.baseUrl]
   * @param {number} [opts.timeoutMs]
   */
  constructor({ baseUrl, apiKey, timeoutMs = 10_000 } = {}) {
    if (!apiKey) {
      throw new Error('PredictedApi requires an API key (pass apiKey; never hardcode it).');
    }
    const base = baseUrl ?? process.env.PREDICTED_API_BASE ?? DEFAULT_BASE_URL;
    this.baseUrl = String(base).replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.timeoutMs = timeoutMs;
  }

  async request(path, { method = 'GET', body, query } = {}) {
    const url = new URL(path, this.baseUrl);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v != null) url.searchParams.set(k, String(v));
      }
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await fetch(url, {
        method,
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${this.apiKey}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        const retryAfter = Number(res.headers?.get?.('retry-after'));
        const retryAfterMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null;
        throw new ApiError(res.status, url.pathname + (url.search || ''), text, retryAfterMs);
      }
      return text ? JSON.parse(text) : {};
    } finally {
      clearTimeout(timer);
    }
  }

  status() {
    return this.request(ENDPOINTS.status);
  }

  instruments(params = {}) {
    return this.request(ENDPOINTS.instruments, { query: params });
  }

  instrument(symbol) {
    return this.request(ENDPOINTS.instrument(symbol));
  }

  account() {
    return this.request(ENDPOINTS.account);
  }

  positions(params = {}) {
    return this.request(ENDPOINTS.positions, { query: params });
  }

  fills(params = {}) {
    return this.request(ENDPOINTS.fills, { query: params });
  }

  listOrders(params = {}) {
    return this.request(ENDPOINTS.orders, { query: params });
  }

  placeOrder(payload) {
    return this.request(ENDPOINTS.orders, { method: 'POST', body: payload });
  }

  cancelOrder(orderId) {
    return this.request(ENDPOINTS.order(orderId), { method: 'DELETE' });
  }
}
