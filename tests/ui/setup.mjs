import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

export default function setup() {
  mkdirSync('.cache/alpha', { recursive: true });
  execFileSync('go', ['build', '-o', '.cache/alpha/opencsv', './cmd/opencsv'], {
    stdio: 'inherit', env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
  });
}
