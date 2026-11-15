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
  let bounds = null;
  if (desktop) {
    try { bounds = JSON.parse(env.OPENCSV_TEST_DISPLAY_BOUNDS); } catch { /* Validated below. */ }
    if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isSafeInteger) || bounds[2] < 1520 || bounds[3] < 1040) {
      throw new Error('Desktop tests require verified OPENCSV_TEST_DISPLAY_BOUNDS as [x,y,width,height], at least 1520x1040.');
    }
  }
  return { desktop, headless: !desktop, display: display || null, bounds,
    launchArgs: bounds ? [`--window-position=${bounds[0] + 40},${bounds[1] + 40}`] : [],
    permissions: desktop ? ['clipboard-read', 'clipboard-write'] : [] };
}

export function windowWithinDisplay(window, bounds) {
  return window.windowState === 'normal' &&
    [window.left, window.top, window.width, window.height].every(Number.isFinite) &&
    window.width > 0 && window.height > 0 && window.left >= bounds[0] && window.top >= bounds[1] &&
    window.left + window.width <= bounds[0] + bounds[2] && window.top + window.height <= bounds[1] + bounds[3];
}

export function requireDesktopTests(env = process.env) {
  const policy = desktopTestPolicy(env);
  if (!policy.desktop) {
    throw new Error('Performance acceptance requires an authorized desktop run. Background results cannot satisfy this gate. See docs/browser-testing.md.');
  }
  return policy;
}

export function nativeClipboardTestPolicy(env = process.env) {
  const mode = env.OPENCSV_NATIVE_CLIPBOARD_MODE || 'diagnostic';
  if (!['diagnostic', 'acceptance'].includes(mode)) throw new Error('Unknown native clipboard test mode');
  const policy = desktopTestPolicy(env);
  if (mode === 'acceptance') requireDesktopTests(env);
  else if (policy.desktop) throw new Error('Clipboard diagnostics must stay in background mode');
  return { ...policy, mode, acceptance: mode === 'acceptance' };
}
