import assert from 'node:assert/strict';
import { performanceFixtures, searchActions, filterActions, sortActions } from './performance-oracle.mjs';
import { lifecycleFixtures } from './lifecycle-oracle.mjs';

export function storageWorkload(label, method, action, repetition = '1') {
  const spec = performanceFixtures.find(item => item.label === label);
  assert.ok(spec && ['path', 'chooser'].includes(method), 'unknown fixture or opening route');
  let project, title, kind;
  if (action === 'lifecycle') {
    const fixture = lifecycleFixtures.find(item => item.name === spec.name);
    const sheet = spec.sheet ?? 'CSV';
    assert.ok(fixture && fixture.sheets.includes(sheet), 'no existing lifecycle case for this fixture');
    assert.equal(repetition, '1', 'one lifecycle case already includes five cycles and a fresh restart');
    project = 'large-workflows-lifecycle';
    title = `${spec.name} ${sheet} ${method}: five query lifecycles and fresh restart`;
    kind = 'lifecycle';
  } else {
    assert.ok([...searchActions, ...filterActions, ...sortActions].includes(action), 'unknown performance action');
    assert.match(repetition, /^[123]$/);
    project = 'large-workflows-perf';
    title = `${label} ${method} ${action} first use run ${repetition}`;
    kind = 'first-use';
  }
  const grep = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$';
  return { spec, method, action, kind, project, title, grep,
    ...(kind === 'first-use' ? { repetition: Number(repetition) } : {}) };
}
