// lib/env.mjs — minimal zero-dependency .env + repo-root helpers.
//
// Side-effect free on import: nothing here touches secrets unless a function
// is explicitly called. main.mjs does NOT import this file — the grader
// entrypoint must stay offline and secret-free by construction.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Absolute path of the repository root (detected by walking up to .git). */
export const REPO_ROOT = (() => {
  const start = dirname(fileURLToPath(import.meta.url)); // <repo>/lib
  let dir = start;
  for (let i = 0; i < 8; i += 1) {
    if (existsSync(join(dir, '.git'))) return dir;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return dirname(start);
})();

/**
 * Parse a .env file into a plain object. Supports KEY=VALUE, blank lines,
 * `#` comments and optional single/double quotes. Values are never printed.
 */
export function parseDotEnv(path = join(REPO_ROOT, '.env')) {
  const out = {};
  if (!existsSync(path)) return out;
  const text = readFileSync(path, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2) {
      const q = value[0];
      if ((q === '"' || q === "'") && value.endsWith(q)) value = value.slice(1, -1);
    }
    if (key) out[key] = value;
  }
  return out;
}

/**
 * Read PREDICTED_API_KEY from process.env, falling back to <repo>/.env.
 * Throws with an actionable message when missing. Never echoes the value.
 */
export function getApiKey() {
  const key = process.env.PREDICTED_API_KEY || parseDotEnv().PREDICTED_API_KEY || '';
  if (!key) {
    throw new Error(
      'PREDICTED_API_KEY is not set. Create .env at the repo root (cp .env.example .env) — never commit it.',
    );
  }
  return key;
}
