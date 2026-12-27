#!/usr/bin/env bash
# tests/verify.sh — offline verification for predicted-predictions-week-01.
#
# Checks:
#   T1  main.mjs copies PREDICTED.json offline, touches no secrets
#   T2  no hardcoded API keys anywhere in the repo; .env untracked+ignored
#   T2b bind.mjs --dry-run produces a deterministic mf1:<base32> bind order
#   T3  client_order_id formats: live mf1.<commit8>.<n>, bind mf1:<base32>
#   T4  engine logic: arb detection, MM skew, daily UTC circuit breaker
#   T5  syntax check of every .mjs file
#
# Requires node >= 22. No network access needed.

set -uo pipefail
cd "$(dirname "$0")/.."

PASS=0
FAIL=0
TMP="$(mktemp -d)"
SAMPLE_CREATED=0

cleanup() {
  if [ "$SAMPLE_CREATED" = "1" ]; then rm -f PREDICTED.json; fi
  rm -f tests/.verify-engines.mjs
  rm -rf "$TMP"
}
trap cleanup EXIT

ok()  { echo "PASS: $1"; PASS=$((PASS + 1)); }
bad() { echo "FAIL: $1"; FAIL=$((FAIL + 1)); }

echo "== T1: main.mjs offline entrypoint =="
if [ ! -f PREDICTED.json ]; then
  SAMPLE_CREATED=1
  printf '{"version":1,"sample":true,"note":"temporary fixture created by tests/verify.sh"}' > PREDICTED.json
fi
if MAKEFUN_BOT_DIR="$PWD" MAKEFUN_OUTPUT_DIR="$TMP/out1" node --experimental-strip-types main.ts >/dev/null 2>&1 &&
   MAKEFUN_BOT_DIR="$PWD" MAKEFUN_OUTPUT_DIR="$TMP/out2" node --experimental-strip-types main.ts >/dev/null 2>&1 &&
   [ -f "$TMP/out1/PREDICTED.json" ] && [ -f "$TMP/out2/PREDICTED.json" ] &&
   cmp -s PREDICTED.json "$TMP/out1/PREDICTED.json" &&
   cmp -s "$TMP/out1/PREDICTED.json" "$TMP/out2/PREDICTED.json"; then
  ok "main.ts copied PREDICTED.json verbatim, byte-identical across two runs (sandbox simulation)"
else
  bad "main.ts failed the sandbox simulation"
fi
if grep -qE 'fetch\(|XMLHttpRequest|https?\.request|net\.|dgram|child_process' main.ts; then
  bad "main.ts references network/process modules — must stay offline"
else
  ok "main.ts performs no network I/O by construction"
fi
if grep -qE 'API_KEY|SECRET|TOKEN' main.ts; then
  bad "main.ts touches secrets — env_secrets must stay false"
else
  ok "main.ts reads no secrets (env_secrets: false)"
fi

echo "== T2: secrets hygiene =="
HITS="$(grep -RInE \
  --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=output \
  --exclude=.env --exclude='*.log' \
  "PREDICTED_API_KEY[[:space:]]*[=:][[:space:]]*[\"'][^\"']+[\"']|\b(sk-[A-Za-z0-9]{16,}|pk_(live|test)_[A-Za-z0-9]{10,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b" \
  . 2>/dev/null || true)"
if [ -n "$HITS" ]; then
  bad "hardcoded key material found:"
  echo "$HITS"
else
  ok "no hardcoded API keys in tracked sources"
fi
if [ -f .env ]; then
  if git ls-files --error-unmatch -- .env >/dev/null 2>&1; then
    bad ".env is tracked by git — it MUST be untracked"
  else
    ok ".env exists and is untracked"
  fi
else
  ok "no .env present (nothing to leak)"
fi
for pat in '.env' '*.log' 'node_modules/' '/output/'; do
  if grep -qF -- "$pat" .gitignore; then
    ok ".gitignore excludes $pat"
  else
    bad ".gitignore missing $pat"
  fi
done

echo "== T2b: bind.mjs dry-run (zero network) =="
MF_ACCOUNT="$(python3 -c "
import json
try:
    print(json.load(open('$HOME/.makefun/credentials'))['keys']['https://make.fun'].get('user_id') or 'local-test')
except Exception:
    print('local-test')
")"
if MAKEFUN_ACCOUNT_ID="$MF_ACCOUNT" PREDICTED_AGENT_ID=agt_kjgs2tfwma3g46de3nw6n3jizy PREDICTED_AGENT_HANDLE=parity-edge \
   node scripts/bind.mjs --dry-run --out "$TMP/bind.json" >/dev/null 2>&1 &&
   grep -qE '"client_order_id": "mf1:[a-z2-7]{40}"' "$TMP/bind.json" &&
   grep -q '"handle": "parity-edge"' "$TMP/bind.json" &&
   ! grep -q '"signature"' "$TMP/bind.json"; then
  ok "bind.mjs --dry-run produced the deterministic mf1:<40-char base32> bind nonce"
else
  bad "bind.mjs --dry-run failed"
fi

echo "== T3+T4: tagging formats + engine logic =="
cat > tests/.verify-engines.mjs <<'EOF'
import { liveClientId, bindClientId, LIVE_TAG_RE, BIND_TAG_RE, utcDayKey, roundToTick } from '../lib/util.mjs';
import { computeBindNonce } from '../scripts/bind.mjs';
import {
  detectSumToOneArb, computeQuotes, circuitBreaker,
  isPredictionMarket, isMarketMakingCandidate,
  isOneWayFlow, isTrendingMarket,
} from '../lib/engines.mjs';

let failures = 0;
const ok = (cond, name) => {
  if (cond) console.log(`  ok: ${name}`);
  else { failures += 1; console.error(`  FAIL: ${name}`); }
};

// T3 — client_order_id tagging
const live = liveClientId('abcdef12', 7);
ok(live === 'mf1.abcdef12.7', `live id is mf1.<commit8>.<n> (${live})`);
ok(LIVE_TAG_RE.test(live), 'live id matches /^mf1\\.[0-9a-f]{8}\\.\\d+$/');
ok(!LIVE_TAG_RE.test('mf2.abcdef12.1') && !LIVE_TAG_RE.test('mf1.abc.1'), 'live id rejects wrong prefix / short commit8');
const b1 = bindClientId('abcdef12', 'MKT-1', 'buy', 0.01, 1);
const b2 = bindClientId('abcdef12', 'MKT-1', 'buy', 0.01, 1);
ok(b1 === b2, 'bind id deterministic for identical inputs');
ok(BIND_TAG_RE.test(b1), `bind id matches /^mf1:[A-Z2-7]{10}$/ (${b1})`);
ok(bindClientId('abcdef12', 'MKT-1', 'buy', 0.02, 1) !== b1, 'bind id changes when inputs change');
const nonce = computeBindNonce('predicted-predictions-week-01', 'acct', 'agt_x');
ok(nonce === computeBindNonce('predicted-predictions-week-01', 'acct', 'agt_x'), 'canonical bind nonce deterministic');
ok(/^mf1:[a-z2-7]{40}$/.test(nonce), `canonical nonce matches ^mf1:[a-z2-7]{40}$ (${nonce.slice(0, 12)}...)`);
ok(computeBindNonce('other-slug', 'acct', 'agt_x') !== nonce, 'canonical nonce changes with slug');

// T4 — Engine 1: sum-to-1 arbitrage
const arb = detectSumToOneArb(
  { asks: [{ price: 0.48, size: 10 }] },
  { asks: [{ price: 0.49, size: 10 }] },
);
ok(arb.arb === true && Math.abs(arb.edge - 0.03) < 1e-9, `Engine 1 fires at cost 0.97 (edge ${(arb.edge * 100).toFixed(1)}%)`);
const noArb = detectSumToOneArb(
  { asks: [{ price: 0.55, size: 10 }] },
  { asks: [{ price: 0.55, size: 10 }] },
);
ok(noArb.arb === false, 'Engine 1 silent when cost >= 0.99');

// T4 — Engine 2: market making quotes + inventory skew (quadratic taper)
const flat = computeQuotes({ bestBidPrice: 0.47, bestAskPrice: 0.53, tick: 0.01, inventory: 0, maxInventory: 50, baseSize: 10 });
ok(flat && flat.bid < flat.ask && flat.bidSize === flat.askSize, 'Engine 2 flat: symmetric two-sided quotes');
const long = computeQuotes({ bestBidPrice: 0.47, bestAskPrice: 0.53, tick: 0.01, inventory: 25, maxInventory: 50, baseSize: 10 });
ok(long && long.bidSize < long.askSize && long.bid <= flat.bid && long.ask <= flat.ask, 'Engine 2 long inventory: quotes skew down to shed exposure');
const capped = computeQuotes({ bestBidPrice: 0.47, bestAskPrice: 0.53, tick: 0.01, inventory: 60, maxInventory: 60, baseSize: 25 });
ok(capped && capped.bidSize === 0 && capped.askSize > 0, 'Engine 2 at inventory cap: adding side taper to 0, shedding side grows (quadratic)');
ok(isMarketMakingCandidate({ bestBidPrice: 0.48, bestAskPrice: 0.53, tick: 0.01, minSpreadTicks: 3 }), 'Engine 2 accepts 5-tick spread (>= 3 ticks)');
ok(!isMarketMakingCandidate({ bestBidPrice: 0.48, bestAskPrice: 0.49, tick: 0.01, minSpreadTicks: 3 }), 'Engine 2 rejects 1-tick spread');
ok(!isMarketMakingCandidate({ bestBidPrice: 0.48, bestAskPrice: 0.51 }), 'Engine 2 default gate rejects 3-tick spread (min is 4 ticks)');
ok(isMarketMakingCandidate({ bestBidPrice: 0.48, bestAskPrice: 0.53 }), 'Engine 2 default gate accepts 5-tick spread');
ok(!isMarketMakingCandidate({ bestBidPrice: 0.40, bestAskPrice: 0.68 }), 'Engine 2 default gate rejects 28-tick spread (max is 25)');

// T4 — Engine 2 flow filter: one-way tape = adverse selection
const oneWay = Array.from({ length: 24 }, (_, i) => ({ side: i < 23 ? 'buy' : 'sell' }));
ok(isOneWayFlow({ events: oneWay, minFills: 6, maxMinorityRatio: 0.25 }), 'flow filter flags 23x buy + 1x sell as one-way');
ok(!isOneWayFlow({ events: [{ side: 'buy' }, { side: 'sell' }, { side: 'buy' }], minFills: 6 }), 'flow filter needs >= minFills fills');
ok(!isOneWayFlow({ events: Array.from({ length: 10 }, (_, i) => ({ side: i % 2 ? 'buy' : 'sell' })) }), 'flow filter passes balanced tape');
ok(!isOneWayFlow({ events: Array.from({ length: 8 }, () => ({ side: 'sell' })), minFills: 6, maxMinorityRatio: 0 }), 'flow filter: ratio 0 disables the gate');

// T4 — Engine 2 trend filter: don't quote into a moving market
const NOW = Date.now();
ok(
  isTrendingMarket({ history: [{ ts: NOW - 300_000, mid: 0.7 }], mid: 0.64, windowMs: 600_000, maxMoveTicks: 5, tick: 0.01, now: NOW }),
  'trend filter flags a 6-tick move in the window',
);
ok(
  !isTrendingMarket({ history: [{ ts: NOW - 300_000, mid: 0.64 }], mid: 0.65, windowMs: 600_000, maxMoveTicks: 5, tick: 0.01, now: NOW }),
  'trend filter passes a 1-tick move',
);
ok(
  !isTrendingMarket({ history: [{ ts: NOW - 900_000, mid: 0.7 }], mid: 0.6, windowMs: 600_000, maxMoveTicks: 5, tick: 0.01, now: NOW }),
  'trend filter ignores history older than the window',
);
ok(!isTrendingMarket({ history: [], mid: 0.7 }), 'trend filter: no history yet -> not trending');

// T4 — Engine 3: daily UTC circuit breaker
const cbDown = circuitBreaker({ dayStartEquity: 100, equity: 98.4 });
ok(cbDown.halt === true && cbDown.allowNew === false, `Engine 3 halts at -1.6% daily (${(cbDown.dailyReturn * 100).toFixed(2)}%)`);
const cbUp = circuitBreaker({ dayStartEquity: 100, equity: 104.2 });
ok(cbUp.allowNew === true && cbUp.sizeFactor === 0.5, 'Engine 3 cuts sizing to 50% at +4.2% daily');
const cbFlat = circuitBreaker({ dayStartEquity: 100, equity: 101 });
ok(cbFlat.allowNew === true && cbFlat.sizeFactor === 1, 'Engine 3 neutral at +1% daily');
ok(
  utcDayKey(new Date('2026-12-31T23:59:59Z')) === '2026-12-31' &&
  utcDayKey(new Date('2027-01-01T00:00:01Z')) === '2027-01-01',
  'UTC day key rolls exactly at 00:00 UTC',
);
ok(
  isPredictionMarket({ asset_class: 'prediction' }) &&
  !isPredictionMarket({ asset_class: 'sports_futures' }) &&
  !isPredictionMarket({}),
  'purity filter: prediction contracts only, unknown -> rejected',
);
ok(roundToTick(0.485, 0.01) === 0.49 && roundToTick(0.474, 0.01) === 0.47, 'tick rounding');

process.exit(failures === 0 ? 0 : 1);
EOF
if node tests/.verify-engines.mjs; then
  ok "client_order_id formats + engine logic unit checks"
else
  bad "engine/tagging unit checks failed (see above)"
fi

echo "== T5: syntax check =="
SYN_OK=0
SYN_TOTAL=0
for f in lib/*.mjs scripts/*.mjs bot/*.mjs; do
  SYN_TOTAL=$((SYN_TOTAL + 1))
  if node --check "$f" >/dev/null 2>&1; then
    SYN_OK=$((SYN_OK + 1))
  else
    bad "syntax: $f"
  fi
done
ok "node --check passed for $SYN_OK/$SYN_TOTAL script files"

echo
echo "verify summary: $PASS passed, $FAIL failed"
if [ "$FAIL" -ne 0 ]; then exit 1; fi
