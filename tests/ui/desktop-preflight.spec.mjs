import { readFile, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { test, expect, alphaDir, waitForDesktopPreflightPage } from './helpers.mjs';
import { requireDesktopTests } from './desktop-policy.mjs';

test.beforeAll(() => { requireDesktopTests(); });
test.setTimeout(240_000);

test('verify native capture and input before measuring the real display cadence', async ({ page, browser }, info) => {
  const run = (process.env.ALPHA_RUN || 'preflight').replace(/[^a-zA-Z0-9_-]/g, '_');
  const releasePath = join(alphaDir, `${run}.release`);
  await unlink(releasePath).catch(error => { if (error.code !== 'ENOENT') throw error; });
  await page.goto('/');
  await waitForDesktopPreflightPage(page);
  const cdp = await page.context().newCDPSession(page);
  const window = await cdp.send('Browser.getWindowForTarget');
  await cdp.detach();
  await writeFile(join(alphaDir, `${run}.ready.json`), JSON.stringify({ window, browser: browser.version(), releasePath }));
  // Release only after native CUA capture and a reversible input are verified.
  await expect.poll(async () => {
    try { return (await readFile(releasePath, 'utf8')).trim(); }
    catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
  }, { timeout: 180_000, intervals: [250] }).toBe('native-capture-and-input-verified');
  const cadence = await page.evaluate(() => new Promise(resolve => {
    const frames = [];
    let previous;
    const tick = now => {
      if (previous !== undefined) frames.push(now - previous);
      previous = now;
      if (frames.length < 120) requestAnimationFrame(tick);
      else {
        const ordered = frames.slice().sort((a, b) => a - b);
        resolve({ frames, p50: ordered[60], p95: ordered[113], screenX, screenY, outerWidth, outerHeight, devicePixelRatio });
      }
    };
    requestAnimationFrame(tick);
  }));
  await writeFile(join(alphaDir, `${run}.cadence.json`), JSON.stringify({ window, cadence, browser: browser.version() }, null, 2));
  await info.attach('display-cadence', { body: JSON.stringify(cadence), contentType: 'application/json' });
  expect(cadence.p50).toBeGreaterThan(14);
  expect(cadence.p50).toBeLessThan(19);
  await unlink(releasePath);
});
