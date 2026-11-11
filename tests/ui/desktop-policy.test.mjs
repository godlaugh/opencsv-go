import { test } from 'node:test';
import assert from 'node:assert/strict';
import { desktopTestPolicy, requireDesktopTests } from './desktop-policy.mjs';
import setup from './setup.mjs';

test('background is headless and has no clipboard permission', () => {
  assert.deepEqual(desktopTestPolicy({}), {
    desktop: false, headless: true, display: null, permissions: [],
  });
  assert.throws(() => requireDesktopTests({}), /authorized desktop run/);
});

test('desktop needs an explicit mode and work screen', () => {
  assert.throws(() => desktopTestPolicy({ OPENCSV_TEST_MODE: 'desktop' }), /work screen/);
  assert.throws(() => desktopTestPolicy({ OPENCSV_TEST_MODE: 'desktop', OPENCSV_TEST_DISPLAY: ' ' }), /work screen/);
  const policy = requireDesktopTests({ OPENCSV_TEST_MODE: 'desktop', OPENCSV_TEST_DISPLAY: 'Yomado - OpenCSV' });
  assert.equal(policy.headless, false);
  assert.deepEqual(policy.permissions, ['clipboard-read', 'clipboard-write']);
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
