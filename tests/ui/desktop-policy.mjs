export function desktopTestPolicy(env = process.env) {
  const mode = env.OPENCSV_TEST_MODE || 'background';
  if (!['background', 'desktop'].includes(mode)) {
    throw new Error('OPENCSV_TEST_MODE must be background or desktop.');
  }
  const desktop = mode === 'desktop';
  const display = env.OPENCSV_TEST_DISPLAY?.trim();
  if (desktop && !display) {
    throw new Error('Desktop tests require an authorized work screen in OPENCSV_TEST_DISPLAY. See docs/browser-testing.md.');
  }
  return { desktop, headless: !desktop, display: display || null,
    permissions: desktop ? ['clipboard-read', 'clipboard-write'] : [] };
}

export function requireDesktopTests(env = process.env) {
  const policy = desktopTestPolicy(env);
  if (!policy.desktop) {
    throw new Error('Performance acceptance requires an authorized desktop run. Background results cannot satisfy this gate. See docs/browser-testing.md.');
  }
  return policy;
}
