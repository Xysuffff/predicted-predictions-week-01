// lib/api.mjs — zero-dependency REST client for api.predicted.gg.
//
// Node >= 22 ships global fetch; no external packages are used.
//
// NOTE: endpoint paths below follow predicted.gg's public REST conventions.
// If the live API differs, adjust ENDPOINTS only — engine logic (lib/engines.mjs)
// and the bot loop (bot/bot.mjs) are independent of the wire format.
//
// Auth: `Authorization: Bearer <key>` where the key comes from .env via
// lib/env.mjs. The key is never hardcoded and never logged by this module.

export const DEFAULT_BASE_URL = 'https://api.predicted.gg';

export const ENDPOINTS = {
  markets: '/v1/markets',
  orderbook: (marketId, outcome) =>
    `/v1/markets/${encodeURIComponent(marketId)}/orderbook${
      outcome ? `?outcome=${encodeURIComponent(outcome)}` : ''
    }`,
  account: '/v1/account',
  fills: '/v1/fills',
  orders: '/v1/orders',
  order: (clientOrderId) => `/v1/orders/${encodeURIComponent(clientOrderId)}`,
};

export class ApiError extends Error {
  constructor(status, path, bodyText) {
    super(`predicted API ${status} on ${path}`);
    this.name = 'ApiError';
    this.status = status;
    this.path = path;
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
      if (!res.ok) throw new ApiError(res.status, url.pathname + (url.search || ''), text);
      return text ? JSON.parse(text) : {};
    } finally {
      clearTimeout(timer);
    }
  }

  markets(params = {}) {
    return this.request(ENDPOINTS.markets, { query: params });
  }

  orderbook(marketId, outcome) {
    return this.request(ENDPOINTS.orderbook(marketId, outcome));
  }

  account() {
    return this.request(ENDPOINTS.account);
  }

  fills(params = {}) {
    return this.request(ENDPOINTS.fills, { query: params });
  }

  placeOrder(payload) {
    return this.request(ENDPOINTS.orders, { method: 'POST', body: payload });
  }

  cancelOrder(clientOrderId) {
    return this.request(ENDPOINTS.order(clientOrderId), { method: 'DELETE' });
  }
}
