import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { desktopTestPolicy } from './desktop-policy.mjs';

export default function setup(config) {
  const policy = desktopTestPolicy();
  if (!policy.desktop && config.projects.some(project => project.use.headless === false)) {
    throw new Error('Headed browser launch is disabled in background mode. See docs/browser-testing.md.');
  }
  mkdirSync('.cache/alpha', { recursive: true });
  execFileSync('go', ['build', '-o', '.cache/alpha/opencsv', './cmd/opencsv'], {
    stdio: 'inherit', env: { ...process.env, GOCACHE: resolve('.cache/go-build') },
  });
}
