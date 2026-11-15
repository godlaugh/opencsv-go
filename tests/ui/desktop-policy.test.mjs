import { test } from 'node:test';
import assert from 'node:assert/strict';
import { desktopTestPolicy, requireDesktopTests, windowWithinDisplay, nativeClipboardTestPolicy } from './desktop-policy.mjs';
import setup from './setup.mjs';

test('background is headless and has no clipboard permission', () => {
  assert.deepEqual(desktopTestPolicy({}), {
    desktop: false, headless: true, display: null, bounds: null, launchArgs: [], permissions: [],
  });
  assert.throws(() => requireDesktopTests({}), /authorized desktop run/);
});

test('desktop needs an explicit mode and work screen', () => {
  assert.throws(() => desktopTestPolicy({ OPENCSV_TEST_MODE: 'desktop' }), /work screen/);
  assert.throws(() => desktopTestPolicy({ OPENCSV_TEST_MODE: 'desktop', OPENCSV_TEST_DISPLAY: ' ' }), /work screen/);
  const policy = requireDesktopTests({ OPENCSV_TEST_MODE: 'desktop', OPENCSV_TEST_DISPLAY: 'Yomado - OpenCSV', OPENCSV_TEST_DISPLAY_BOUNDS: '[1728,0,1920,1080]' });
  assert.equal(policy.headless, false);
  assert.deepEqual(policy.launchArgs, ['--window-position=1768,40']);
  assert.deepEqual(policy.permissions, ['clipboard-read', 'clipboard-write']);
});

test('desktop bounds are explicit and windows must stay inside them', () => {
  const env = { OPENCSV_TEST_MODE: 'desktop', OPENCSV_TEST_DISPLAY: 'test' };
  for (const value of [undefined, '', '0,0,1920,1080', '[0,0,0,0]', '[0,0,1000,800]']) {
    assert.throws(() => desktopTestPolicy({ ...env, OPENCSV_TEST_DISPLAY_BOUNDS: value }), /verified OPENCSV_TEST_DISPLAY_BOUNDS/);
  }
  const window = { left: 1768, top: 40, width: 1440, height: 985, windowState: 'normal' };
  assert.equal(windowWithinDisplay(window, [1728, 0, 1920, 1080]), true);
  assert.equal(windowWithinDisplay({ ...window, left: 10 }, [1728, 0, 1920, 1080]), false);
  assert.equal(windowWithinDisplay({ ...window, top: 100 }, [1728, 0, 1920, 1080]), false);
  assert.equal(windowWithinDisplay({ ...window, windowState: 'minimized' }, [1728, 0, 1920, 1080]), false);
});

test('invalid mode fails closed', () => {
  assert.throws(() => desktopTestPolicy({ OPENCSV_TEST_MODE: 'deskop' }), /must be/);
});

test('global setup rejects --headed before building or launching', () => {
  const previous = process.env.OPENCSV_TEST_MODE;
  try {
    process.env.OPENCSV_TEST_MODE = 'background';
    assert.throws(() => setup({ projects: [{ use: { headless: false } }] }), /Headed browser launch is disabled/);
  } finally {
    if (previous === undefined) delete process.env.OPENCSV_TEST_MODE;
    else process.env.OPENCSV_TEST_MODE = previous;
  }
});

test('native clipboard diagnostics stay headless and permission-free by default', () => {
  const policy = nativeClipboardTestPolicy({});
  assert.equal(policy.acceptance, false);
  assert.equal(policy.headless, true);
  assert.deepEqual(policy.permissions, []);
});

test('native clipboard acceptance requires both explicit opt-in and authorized desktop policy', () => {
  assert.throws(() => nativeClipboardTestPolicy({ OPENCSV_NATIVE_CLIPBOARD_MODE: 'acceptance' }), /authorized desktop/);
  const env = { OPENCSV_TEST_MODE: 'desktop', OPENCSV_TEST_DISPLAY: 'task-owned screen',
    OPENCSV_TEST_DISPLAY_BOUNDS: '[1728,0,1920,1080]' };
  assert.throws(() => nativeClipboardTestPolicy(env), /background/);
  const policy = nativeClipboardTestPolicy({ ...env, OPENCSV_NATIVE_CLIPBOARD_MODE: 'acceptance' });
  assert.equal(policy.acceptance, true);
  assert.equal(policy.headless, false);
  assert.deepEqual(policy.permissions, ['clipboard-read', 'clipboard-write']);
});

test('unknown native clipboard modes fail closed', () => {
  assert.throws(() => nativeClipboardTestPolicy({ OPENCSV_NATIVE_CLIPBOARD_MODE: 'native' }), /Unknown/);
});
