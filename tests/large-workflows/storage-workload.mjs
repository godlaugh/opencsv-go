import assert from 'node:assert/strict';
import { performanceFixtures, searchActions, filterActions, sortActions } from './performance-oracle.mjs';
import { lifecycleFixtures } from './lifecycle-oracle.mjs';
import { cancellationWorkloads } from './cancellation-workloads.mjs';
import { nativeStorageFixtures } from './native-storage-oracle.mjs';
import { nativeFaultScenarios } from './native-fault-scenarios.mjs';

export function storageWorkload(label, method, action, repetition = '1') {
  const native = ['native-recovery', 'native-faults', 'native-permission-faults'].includes(action);
  const spec = (native ? nativeStorageFixtures : performanceFixtures).find(item => item.label === label);
  assert.ok(spec && ['path', 'chooser'].includes(method), 'unknown fixture or opening route');
  let project, title, kind;
  if (action === 'native-faults' || action === 'native-permission-faults') {
    assert.equal(method, spec.format === 'csv' ? 'path' : 'chooser', 'use the existing native fault route');
    assert.equal(repetition, '1', 'one fault case includes all bounded-write failures and a fresh restart');
    project = 'large-sort';
    const scenario = action === 'native-permission-faults' ? 'bounded-permissions' : 'bounded-writes';
    title = `${spec.format} ${nativeFaultScenarios.find(item => item.name === scenario).title}`;
    kind = 'native-faults';
  } else if (action === 'native-recovery') {
    assert.equal(method, spec.format === 'csv' ? 'path' : 'chooser', 'use the existing native recovery route');
    assert.equal(repetition, '1', 'one recovery case includes a fresh restart');
    project = 'native-storage-diagnostics';
    title = `${spec.format} production native diagnostics survive recovery, mapped search, close and restart`;
    kind = 'native-recovery';
  } else if (action === 'lifecycle') {
    const fixture = lifecycleFixtures.find(item => item.name === spec.name);
    const sheet = spec.sheet ?? 'CSV';
    assert.ok(fixture && fixture.sheets.includes(sheet), 'no existing lifecycle case for this fixture');
    assert.equal(repetition, '1', 'one lifecycle case already includes five cycles and a fresh restart');
    project = 'large-workflows-lifecycle';
    title = `${spec.name} ${sheet} ${method}: five query lifecycles and fresh restart`;
    kind = 'lifecycle';
  } else if (action.startsWith('cancel-')) {
    const phase = action.slice('cancel-'.length);
    assert.ok(cancellationWorkloads.some(([fixture, candidate]) => fixture === label && candidate === phase),
      'no existing cancellation case for this fixture and phase');
    assert.match(repetition, /^[123]$/);
    project = 'large-workflows-cancel';
    title = `${label} ${method} ${phase} cancellation run ${repetition}`;
    kind = 'cancellation';
  } else {
    assert.ok([...searchActions, ...filterActions, ...sortActions].includes(action), 'unknown performance action');
    assert.match(repetition, /^[123]$/);
    project = 'large-workflows-perf';
    title = `${label} ${method} ${action} first use run ${repetition}`;
    kind = 'first-use';
  }
  const grep = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$';
  return { spec, method, action, kind, project, title, grep,
    ...(['first-use', 'cancellation'].includes(kind) ? { repetition: Number(repetition) } : {}) };
}
