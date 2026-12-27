// Sandbox entrypoint for predicted-perps-week-01 (program/v1, Node 22, stdlib only).
// Offline: copies PREDICTED.json from MAKEFUN_BOT_DIR (default /bot) to
// MAKEFUN_OUTPUT_DIR (default /output). Live trading runs outside the sandbox
// via node/bot.mjs; no secrets are read here (env_secrets: false).

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Treat empty/whitespace env values as unset so a blank override cannot
// silently point the copy at the working directory.
const envDir = (name: string, fallback: string): string => {
  const value = process.env[name]?.trim();
  return value ? value : fallback;
};

const BOT_DIR = envDir('MAKEFUN_BOT_DIR', '/bot');
const OUTPUT_DIR = envDir('MAKEFUN_OUTPUT_DIR', '/output');
const source = join(BOT_DIR, 'PREDICTED.json');
const destination = join(OUTPUT_DIR, 'PREDICTED.json');

try {
  // Fail loudly in the sandbox (not at grading) if the bind receipt is
  // missing, malformed, or lacks the handle the API resolves agents by.
  const parsed: unknown = JSON.parse(readFileSync(source, 'utf8'));
  const handle = (parsed as { handle?: unknown } | null)?.handle;
  if (typeof handle !== 'string' || handle.trim() === '') {
    throw new Error('PREDICTED.json has no non-empty "handle" field');
  }
  mkdirSync(OUTPUT_DIR, { recursive: true });
  copyFileSync(source, destination);
  // Verify the copy landed byte-identical; a truncated write must fail the
  // sandbox run rather than submit a corrupt receipt.
  const written = readFileSync(destination);
  if (!written.equals(readFileSync(source))) {
    throw new Error('copied PREDICTED.json differs from the source file');
  }
  console.log(`Copied PREDICTED.json (${written.length} bytes, handle=${handle}) to ${destination}`);
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
