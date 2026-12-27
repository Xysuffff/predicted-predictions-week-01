// Sandbox entrypoint for predicted-predictions-week-01 — Parity Edge (@itsyuraaa22).
// Contract: copy PREDICTED.json (the bind-by-receipt file) from the repository
// root (/bot in the grading sandbox) to /output/PREDICTED.json.
//
// Runs fully offline with env_secrets: false — it reads nothing but the bind
// file this repository ships and writes nothing but its copy. The live trading
// strategy itself (bot/, lib/, scripts/) runs on the entrant's own
// infrastructure against predicted.gg; see README.md.

import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const src = join(resolve(botDir), 'PREDICTED.json');
const dst = join(outDir, 'PREDICTED.json');

function fail(msg: string): never {
  console.error(`[main] ${msg}`);
  process.exit(1);
}

if (!existsSync(src)) {
  fail(`PREDICTED.json not found in ${botDir}`);
}

// Integrity gate, still offline: the bind file must be valid JSON.
try {
  JSON.parse(readFileSync(src, 'utf8'));
} catch (err) {
  fail(`PREDICTED.json is not valid JSON: ${(err as Error).message}`);
}

try {
  mkdirSync(outDir, { recursive: true });
  copyFileSync(src, dst);
} catch (err) {
  fail(`copy failed (${src} -> ${dst}): ${(err as Error).message}`);
}

if (!existsSync(dst) || statSync(dst).size !== statSync(src).size) {
  fail('post-copy verification failed: size mismatch');
}

console.log(`[main] PREDICTED.json copied to ${dst}`);
