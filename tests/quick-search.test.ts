import assert from 'node:assert/strict';
import test from 'node:test';
import { availableTasks, matches, parseSearch, shortcut } from '../src/quick-search';
import type { TaskSummary } from '../shared/types';

test('palette prefixes switch scopes only in the combined search', () => {
  assert.deepEqual(parseSearch(' /plan ', 'all'), { scope: 'actions', query: 'plan' });
  assert.deepEqual(parseSearch('@src/demo.ts', 'all'), { scope: 'files', query: 'src/demo.ts' });
  assert.deepEqual(parseSearch('/Users/dev', 'projects'), { scope: 'projects', query: '/Users/dev' });
  assert.deepEqual(parseSearch('@scope', 'tasks'), { scope: 'tasks', query: '@scope' });
  assert.ok(matches('APP vue', 'App', '/dev/vue'));
  assert.ok(!matches('APP vue', 'App', '/dev/react'));
});

test('shortcuts ignore composing, repeated, consumed and modified keys', () => {
  const base = { key: 'K', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, repeat: false, defaultPrevented: false, isComposing: false };
  assert.equal(shortcut(base), 'palette');
  assert.equal(shortcut({ ...base, key: 'P', shiftKey: true }), 'palette');
  assert.equal(shortcut({ ...base, key: 'p' }), 'files');
  for (const flag of ['ctrlKey','altKey','shiftKey','repeat','defaultPrevented','isComposing']) {
    assert.equal(shortcut({ ...base, [flag]: true }), undefined);
  }
  assert.equal(shortcut({ ...base, metaKey: false }), undefined);
});

test('search retains standalone chats and excludes history for removed projects', () => {
  const tasks = ['a', '', 'removed'].map(projectId => ({ projectId } as TaskSummary));
  assert.deepEqual(availableTasks(tasks, new Map([['a', 'A']])), tasks.slice(0, 2));
});
