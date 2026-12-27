#!/usr/bin/env node
// main.mjs — offline grader entrypoint for predicted-predictions-week-01.
//
// Contract: copies PREDICTED.json (repo root) to /output/PREDICTED.json,
// creating /output when it does not exist.
//
//   * No network access of any kind.
//   * No secret access (env_secrets: false) — this file never reads API keys.
//   * Node >= 22, ESM, zero external dependencies.
//
// OUTPUT_DIR may override the destination for local testing; the grader path
// stays the default: /output/PREDICTED.json.

import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = dirname(fileURLToPath(import.meta.url));
const src = join(repoRoot, 'PREDICTED.json');
const outDir = process.env.OUTPUT_DIR?.trim() ? resolve(process.env.OUTPUT_DIR) : '/output';
const dst = join(outDir, 'PREDICTED.json');

function fail(msg) {
  console.error(`[main] ${msg}`);
  process.exit(1);
}

if (!existsSync(src)) {
  fail('PREDICTED.json not found at repo root — run scripts/bind.mjs first.');
}

// Cheap integrity gate, still fully offline: the bind file must be valid JSON.
try {
  JSON.parse(readFileSync(src, 'utf8'));
} catch (err) {
  fail(`PREDICTED.json is not valid JSON: ${err.message}`);
}

try {
  mkdirSync(outDir, { recursive: true });
  copyFileSync(src, dst);
} catch (err) {
  fail(`copy failed (${src} -> ${dst}): ${err.message}`);
}

if (!existsSync(dst) || statSync(dst).size !== statSync(src).size) {
  fail('post-copy verification failed: size mismatch');
}

console.log(`[main] copied PREDICTED.json -> ${dst} (offline, no secrets)`);
