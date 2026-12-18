import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { FileNameIndex, walkSearchFiles } from '../engine/file-search';
import { projectFiles, searchFiles } from '../engine/project-files';

test('search follows nested gitignore rules, invalidates edited rules and supports ranked directory/type filters', async () => {
  const x = await fixture();
  try {
    await fs.mkdir(path.join(x.root, 'src')); await fs.mkdir(path.join(x.root, 'generated'));
    for (const file of ['src/app.ts', 'src/app.test.ts', 'src/app.js', 'app.ts', 'generated/app.ts']) await fs.writeFile(path.join(x.root, file), 'needle');
    await fs.writeFile(path.join(x.root, '.gitignore'), 'generated/\n*.js\n');
    await fs.writeFile(path.join(x.root, 'src', '.gitignore'), '*.test.ts\n!app.js\n');
    const index = new FileNameIndex();
    assert.deepEqual((await index.search(x.root, 'app ext:ts in:src', x.tools)).paths, ['src/app.ts']);
    assert.deepEqual((await index.search(x.root, 'app.js', x.tools)).paths, ['src/app.js']);
    assert.deepEqual((await index.search(x.root, 'app.ts', x.tools)).paths, ['app.ts', 'src/app.ts']);
    await fs.writeFile(path.join(x.root, 'src', '.gitignore'), '!app.test.ts\n');
    assert.deepEqual((await index.search(x.root, 'ext:ts in:src', x.tools)).paths, ['src/app.test.ts', 'src/app.ts']);
    const result = await x.tools.execute('search_files', { query: 'needle', mode: 'content', path: 'src', extensions: ['ts'] });
    assert.match(result, /src\/app.ts:1/); assert.match(result, /app.test.ts:1/); assert.doesNotMatch(result, /app.js/);
    await fs.symlink(path.join(x.home, 'outside-ignore'), path.join(x.root, 'src', 'unsafe'));
    assert.ok(!(await index.search(x.root, '', x.tools)).paths.some(p => p.includes('unsafe')));
  } finally { await x.cleanup(); }
});
import { ToolRegistry } from '../engine/tools';

test('filename search matches abbreviated slash-separated components in path order', async () => {
  const x = await fixture(), index = new FileNameIndex();
  try {
    const files = ['src/views/distrib/activity/index.vue', 'src/views/distrib/chf/activity/index.vue',
      'src/views/sale/accountActivity/index.vue', 'src/views/activity/nested/index.ts',
      'src/views/index/activity.vue', 'src/views/activity-index.vue'];
    for (const file of files) {
      await fs.mkdir(path.dirname(path.join(x.root, file)), { recursive: true });
      await fs.writeFile(path.join(x.root, file), '');
    }
    const expected = files.slice(0, 4).sort((a, b) => a.localeCompare(b));
    for (const query of ['acti/index', 'ACTI/INDEX', 'views/acti/index', 'src/views/distrib/acti/index']) {
      const matches = query.startsWith('src/') ? expected.filter(p => p.includes('/distrib/')) : expected;
      assert.deepEqual((await index.search(x.root, query, x.tools)).paths, matches, query);
    }
    assert.deepEqual((await index.search(x.root, 'acti/index ext:vue in:src/views/distrib', x.tools)).paths,
      expected.filter(p => p.includes('/distrib/')));
    assert.deepEqual((await index.search(x.root, 'activity/index.vue', x.tools)).paths,
      expected.filter(p => p.endsWith('.vue')));
    assert.deepEqual((await index.search(x.root, 'src/views/distrib/activity/index.vue', x.tools)).paths, files.slice(0, 2));
    assert.deepEqual((await index.search(x.root, 'acti/missing/index', x.tools)).paths, []);
    assert.deepEqual((await index.search(x.root, 'acti/acti/index', x.tools)).paths, []);
    assert.equal((await index.search(x.root, 'index', x.tools)).paths.length, files.length);
  } finally { index.clear(); await x.cleanup(); }
});

async function fixture() {
  // Match ToolRegistry.init() canonicalization, including macOS /var -> /private/var.
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'jalo-search-'))), root = path.join(home, 'project');
  await fs.mkdir(root);
  const controller = new AbortController();
  const tools = new ToolRegistry({ root, backupDir: path.join(home, 'backups'), signal: controller.signal, timeout: 1, mode: 'review', emit: () => {}, approve: async () => false });
  await tools.init();
  return { home, root, tools, controller, cleanup: () => fs.rm(home, { recursive: true, force: true }) };
}

test('filename queries share one scan, reuse names without reading contents, and validate only directories', async t => {
  const x = await fixture();
  try {
    await fs.mkdir(path.join(x.root, 'src'));
    await Promise.all(Array.from({ length: 400 }, (_, i) => fs.writeFile(path.join(x.root, 'src', `File${i}.ts`), 'body')));
    // This case measures cache reuse without filesystem changes. macOS may deliver
    // delayed fixture-creation notifications; watcher invalidation is tested separately.
    t.mock.method(fsSync, 'watch', () => Object.assign(new EventEmitter(), { close() {} }));
    const open = fs.opendir, lstat = fs.lstat; let opens = 0, stats = 0;
    t.mock.method(fs, 'opendir', async (full: string) => { opens++; return open(full); });
    t.mock.method(fs, 'lstat', async (full: string) => { stats++; return lstat(full); });
    t.mock.method(fs, 'readFile', () => { throw new Error('Filename search must not read bodies'); });
    const index = new FileNameIndex();
    const [a, b] = await Promise.all([index.search(x.root, 'file12', x.tools), index.search(x.root, 'file23', x.tools)]);
    assert.equal(opens, 2); assert.ok(a.paths.includes('src/File12.ts')); assert.ok(b.paths.includes('src/File23.ts'));
    const before = stats;
    assert.deepEqual(await index.search(x.root, 'SRC/FILE12.TS', x.tools), { paths: ['src/File12.ts'], truncated: false });
    assert.equal(opens, 2); assert.equal(stats - before, 2);
  } finally { t.mock.restoreAll(); await x.cleanup(); }
});

test('cached names reflect creates, renames, deletes and file or parent link replacements', async () => {
  const x = await fixture();
  try {
    await fs.mkdir(path.join(x.root, 'src')); await fs.writeFile(path.join(x.root, 'src', 'one.ts'), 'one');
    const index = new FileNameIndex();
    const search = () => index.search(x.root, '.ts', x.tools);
    assert.deepEqual((await search()).paths, ['src/one.ts']);
    await fs.writeFile(path.join(x.root, 'src', 'two.ts'), 'two');
    assert.deepEqual((await search()).paths, ['src/one.ts', 'src/two.ts']);
    await fs.rename(path.join(x.root, 'src', 'two.ts'), path.join(x.root, 'src', 'three.ts'));
    assert.deepEqual((await search()).paths, ['src/one.ts', 'src/three.ts']);
    await fs.unlink(path.join(x.root, 'src', 'one.ts'));
    await fs.symlink('three.ts', path.join(x.root, 'src', 'one.ts'));
    assert.deepEqual((await search()).paths, ['src/three.ts']);
    await fs.rename(path.join(x.root, 'src'), path.join(x.home, 'moved'));
    await fs.symlink(path.join(x.home, 'moved'), path.join(x.root, 'src'));
    assert.deepEqual((await search()).paths, []);
    await fs.rm(path.join(x.root, 'src')); await fs.mkdir(path.join(x.root, 'src'));
    await fs.writeFile(path.join(x.root, 'src', 'new.ts'), 'new');
    assert.deepEqual((await search()).paths, ['src/new.ts']);
  } finally { await x.cleanup(); }
});

test('directory notifications invalidate cached names even when all metadata stamps are unchanged', async t => {
  const x = await fixture(), index = new FileNameIndex({ recursiveWatch: false });
  try {
    const src = path.join(x.root, 'src'); await fs.mkdir(src);
    await fs.writeFile(path.join(src, 'one.ts'), 'one');
    await fs.writeFile(path.join(src, 'three.ts'), 'three');
    const lstat = fs.lstat, frozen = new Map(await Promise.all([x.root, src].map(async full => [full, await lstat(full)] as const)));
    t.mock.method(fs, 'lstat', async (full: string) => frozen.get(full) || lstat(full));
    const callbacks = new Map<string, () => void>();
    t.mock.method(fsSync, 'watch', (full: any, _options: any, listener: any) => {
      callbacks.set(String(full), listener);
      return Object.assign(new EventEmitter(), { close() {} }) as any;
    });
    assert.deepEqual((await index.search(x.root, '.ts', x.tools)).paths, ['src/one.ts', 'src/three.ts']);
    await fs.unlink(path.join(src, 'one.ts')); await fs.symlink('three.ts', path.join(src, 'one.ts'));
    callbacks.get(src)!();
    assert.deepEqual((await index.search(x.root, '.ts', x.tools)).paths, ['src/three.ts']);
    await fs.rename(path.join(src, 'three.ts'), path.join(src, 'other.ts'));
    callbacks.get(src)!();
    assert.deepEqual((await index.search(x.root, 'other.ts', x.tools)).paths, ['src/other.ts']);
  } finally { index.clear(); t.mock.restoreAll(); await x.cleanup(); }
});

test('watch errors and unavailable monitoring fall back to rescans, and eviction/clear release handles', async t => {
  const x = await fixture(), index = new FileNameIndex({ maxIndexes: 1 });
  const watchers: (EventEmitter & { closed: boolean; close(): void })[] = [];
  try {
    t.mock.method(fsSync, 'watch', () => {
      const watcher = Object.assign(new EventEmitter(), { closed: false, close() { this.closed = true; } });
      watchers.push(watcher); return watcher as any;
    });
    await index.search(x.root, '', x.tools);
    watchers[0].emit('error', new Error('watch lost'));
    assert.equal(watchers[0].closed, true);
    await index.search(x.root, '', x.tools);
    const other = path.join(x.home, 'other'); await fs.mkdir(other);
    await index.search(other, '', await projectFiles(other));
    assert.equal(watchers[1].closed, true, 'LRU eviction closes the old project watcher');
    index.clear(); assert.ok(watchers.every(watcher => watcher.closed));
    t.mock.method(fsSync, 'watch', () => { throw new Error('watch unavailable'); });
    const open = fs.opendir; let opens = 0;
    t.mock.method(fs, 'opendir', async (full: string) => { opens++; return open(full); });
    await index.search(x.root, '', x.tools); await index.search(x.root, '', x.tools);
    assert.equal(opens, 2, 'unmonitored indexes are rebuilt instead of silently reused');
  } finally { index.clear(); t.mock.restoreAll(); await x.cleanup(); }
});

test('recursive watch reuses large project indexes and filters notifications from skipped subtrees', async t => {
  const x = await fixture(), index = new FileNameIndex({ recursiveWatch: true });
  try {
    await Promise.all(Array.from({ length: 130 }, (_, i) => fs.mkdir(path.join(x.root, String(i)))));
    await fs.writeFile(path.join(x.root, '129', 'file.ts'), '');
    await fs.mkdir(path.join(x.root, 'generated'));
    await fs.writeFile(path.join(x.root, '.gitignore'), 'generated/\n');
    const watchers: { notify: (event: string, name: string | null) => void; closed: boolean }[] = [];
    t.mock.method(fsSync, 'watch', (root: string, options: { recursive?: boolean }, notify: typeof watchers[number]['notify']) => {
      assert.equal(root, x.root); assert.equal(options.recursive, true);
      const watcher = Object.assign(new EventEmitter(), { notify, closed: false, close() { this.closed = true; } });
      watchers.push(watcher); return watcher;
    });
    const open = fs.opendir; let opens = 0;
    t.mock.method(fs, 'opendir', async (full: string) => { opens++; return open(full); });
    assert.deepEqual((await index.search(x.root, 'f', x.tools)).paths, ['129/file.ts']);
    assert.equal(opens, 131); assert.equal(watchers.length, 1);
    watchers[0].notify('rename', 'generated/output.ts');
    assert.deepEqual((await index.search(x.root, 'fi', x.tools)).paths, ['129/file.ts']);
    assert.equal(opens, 131);
    watchers[0].notify('rename', '129/file.ts');
    await index.search(x.root, 'file', x.tools);
    assert.equal(opens, 262); assert.equal(watchers[0].closed, true);
    watchers[1].notify('rename', null);
    await index.search(x.root, 'file', x.tools);
    assert.equal(opens, 393); assert.equal(watchers.length, 3);
    index.clear(); assert.ok(watchers.every(w => w.closed));
  } finally { index.clear(); t.mock.restoreAll(); await x.cleanup(); }
});

test('unavailable recursive watch falls back to bounded watches and releases them after clear during a scan', async t => {
  const x = await fixture(), index = new FileNameIndex({ recursiveWatch: true });
  const watchers: { closed: boolean }[] = [];
  try {
    t.mock.method(fsSync, 'watch', (_root: string, options: { recursive?: boolean }) => {
      if (options.recursive) throw new Error('recursive watch unavailable');
      const watcher = Object.assign(new EventEmitter(), { closed: false, close() { this.closed = true; } });
      watchers.push(watcher); return watcher as any;
    });
    await Promise.all(Array.from({ length: 130 }, (_, i) => fs.mkdir(path.join(x.root, String(i)))));
    await index.search(x.root, '', x.tools);
    assert.equal(watchers.length, 128); assert.ok(watchers.every(watcher => watcher.closed));
    index.clear(); watchers.length = 0;
    const other = path.join(x.home, 'pending'); await fs.mkdir(other);
    const otherTools = await projectFiles(other);
    const open = fs.opendir;
    let entered!: () => void, unblock!: () => void;
    const scanning = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { unblock = resolve; });
    t.mock.method(fs, 'opendir', async (full: string) => { entered(); await gate; return open(full); });
    const pending = index.search(other, '', otherTools);
    await scanning; index.clear(); unblock(); await pending;
    assert.equal(watchers.length, 1);
    assert.ok(watchers.every(watcher => watcher.closed), 'pending scans release their own watchers after invalidation');
  } finally { index.clear(); t.mock.restoreAll(); await x.cleanup(); }
});

test('result cap does not prevent a later narrow query from finding other indexed files', async () => {
  const x = await fixture();
  try {
    await Promise.all(Array.from({ length: 100 }, (_, i) => fs.writeFile(path.join(x.root, `f${String(i).padStart(3, '0')}.ts`), '')));
    const broad = await searchFiles(x.root, '');
    assert.equal(broad.paths.length, 80); assert.equal(broad.truncated, true);
    assert.deepEqual(await searchFiles(x.root, 'f099.ts'), { paths: ['f099.ts'], truncated: false });
    assert.deepEqual(await searchFiles(x.root, 'missing'), { paths: [], truncated: false });
    await Promise.all(Array.from({ length: 20 }, (_, i) => fs.unlink(path.join(x.root, `f${String(i).padStart(3, '0')}.ts`))));
    const exact = await searchFiles(x.root, '.ts'); assert.equal(exact.paths.length, 80); assert.equal(exact.truncated, false);
  } finally { await x.cleanup(); }
});

test('an explicit directory has its own scan budget and indexes only that subtree', async t => {
  const x = await fixture(), index = new FileNameIndex({ maxEntries: 6, recursiveWatch: false });
  try {
    const scope = path.join(x.root, 'src', 'Feature');
    const nested = path.join(scope, 'nested');
    await fs.mkdir(nested, { recursive: true });
    await fs.writeFile(path.join(nested, 'needle.ts'), '');
    await fs.writeFile(path.join(nested, 'needle.js'), '');
    await fs.writeFile(path.join(x.root, 'src', 'needle.ts'), '');
    await Promise.all(Array.from({ length: 20 }, (_, i) => fs.writeFile(path.join(x.root, `filler-${i}.ts`), '')));
    t.mock.method(fsSync, 'watch', () => Object.assign(new EventEmitter(), { close() {} }));
    const open = fs.opendir, opened: string[] = [];
    t.mock.method(fs, 'opendir', async (full: string) => { opened.push(full); return open(full); });

    assert.deepEqual(await index.search(x.root, 'needle ext:ts', x.tools), { paths: [], truncated: true });
    assert.deepEqual(await index.search(x.root, 'needle ext:ts IN:src in:src/Feature/', x.tools),
      { paths: ['src/Feature/nested/needle.ts'], truncated: false });
    assert.deepEqual(opened, [x.root, scope, nested]);
    assert.deepEqual(await index.search(x.root, 'needle ext:js in:src/Feature', x.tools),
      { paths: ['src/Feature/nested/needle.js'], truncated: false });
    assert.deepEqual(await index.search(x.root, 'in:src in:unrelated needle', x.tools), { paths: [], truncated: false });
    assert.deepEqual(await index.search(x.root, 'in:missing needle', x.tools), { paths: [], truncated: false });
    assert.deepEqual(opened, [x.root, scope, nested], 'typing new keywords reuses the scoped index');

    index.clear(x.root);
    assert.deepEqual((await index.search(x.root, 'needle ext:ts in:src/Feature', x.tools)).paths, ['src/Feature/nested/needle.ts']);
    assert.deepEqual(opened.slice(-2), [scope, nested]);

    await Promise.all(Array.from({ length: 8 }, (_, i) => fs.writeFile(path.join(scope, `local-${i}.txt`), '')));
    assert.deepEqual(await index.search(x.root, 'in:src/Feature absent', x.tools), { paths: [], truncated: true });
  } finally { index.clear(); t.mock.restoreAll(); await x.cleanup(); }
});

test('explicit scopes respect ancestor ignore rules and cannot traverse unsafe directories', async () => {
  const x = await fixture(), index = new FileNameIndex();
  try {
    await fs.mkdir(path.join(x.root, 'src', 'hidden'), { recursive: true });
    await fs.mkdir(path.join(x.root, 'node_modules'));
    await fs.writeFile(path.join(x.root, 'src', 'hidden', 'needle.ts'), '');
    await fs.writeFile(path.join(x.root, 'src', 'hidden', '.gitignore'), '!needle.ts\n');
    await fs.writeFile(path.join(x.root, 'node_modules', 'needle.ts'), '');
    await fs.symlink(x.home, path.join(x.root, 'link'));
    await fs.writeFile(path.join(x.home, 'needle.ts'), '');
    const scopedSearch = () => index.search(x.root, 'needle in:src/hidden', x.tools);
    assert.deepEqual((await scopedSearch()).paths, ['src/hidden/needle.ts']);

    // New rules outside the scoped folder must also invalidate its index.
    await fs.writeFile(path.join(x.root, '.gitignore'), 'src/hidden/\n');
    assert.deepEqual(await scopedSearch(), { paths: [], truncated: false });
    await fs.writeFile(path.join(x.root, '.gitignore'), '# no exclusions\n');
    assert.deepEqual((await scopedSearch()).paths, ['src/hidden/needle.ts']);
    assert.deepEqual(await index.search(x.root, 'needle in:node_modules', x.tools), { paths: [], truncated: false });
    assert.deepEqual(await index.search(x.root, 'needle in:../', x.tools), { paths: [], truncated: false });
    await assert.rejects(index.search(x.root, 'needle in:link', x.tools), /项目范围|符号链接/);
  } finally { index.clear(); await x.cleanup(); }
});

test('index ignores dependency trees, links and special files; roots remain isolated and safe', async () => {
  const x = await fixture();
  try {
    for (const directory of ['.git', 'node_modules', 'dist', 'build', '.next', '.venv', 'coverage']) {
      await fs.mkdir(path.join(x.root, directory)); await fs.writeFile(path.join(x.root, directory, 'secret.ts'), 'secret');
    }
    await fs.mkdir(path.join(x.root, 'empty')); await fs.writeFile(path.join(x.root, 'visible.ts'), '');
    await fs.writeFile(path.join(x.home, 'outside.ts'), '');
    await fs.symlink(x.home, path.join(x.root, 'linked')); await fs.symlink('visible.ts', path.join(x.root, 'link.ts'));
    assert.deepEqual(await searchFiles(x.root, '.ts'), { paths: ['visible.ts'], truncated: false });
    const other = path.join(x.home, 'other'); await fs.mkdir(other); await fs.writeFile(path.join(other, 'other.ts'), '');
    assert.deepEqual((await searchFiles(other, '.ts')).paths, ['other.ts']);
    await assert.rejects(x.tools.execute('search_files', { query: '.ts', mode: 'name', path: '../' }), /范围/);
    await assert.rejects(x.tools.execute('search_files', { query: '.ts', mode: 'name', path: 'linked' }), /范围|符号链接/);
    await assert.rejects(x.tools.execute('search_files', { query: '.ts', mode: 'name', path: '.git' }), /\.git/);
  } finally { await x.cleanup(); }
});

test('entry budget bounds enumeration, reports incomplete results, and closes handles', async t => {
  const x = await fixture();
  try {
    await Promise.all(Array.from({ length: 120 }, (_, i) => fs.writeFile(path.join(x.root, `${i}.txt`), '')));
    const open = fs.opendir, handles: Awaited<ReturnType<typeof fs.opendir>>[] = [];
    t.mock.method(fs, 'opendir', async (full: string) => { const handle = await open(full); handles.push(handle); return handle; });
    const budget = { maxEntries: 20, visited: 0, truncated: false }, files: string[] = [];
    for await (const file of walkSearchFiles(x.tools, '.', budget)) files.push(file);
    assert.equal(files.length, 20); assert.equal(budget.visited, 21); assert.equal(budget.truncated, true);
    assert.equal(handles.length, 1); await assert.rejects(async () => handles[0].read(), { code: 'ERR_DIR_CLOSED' });
    assert.equal((await new FileNameIndex({ maxEntries: 20 }).search(x.root, 'absent', x.tools)).truncated, true);
  } finally { t.mock.restoreAll(); await x.cleanup(); }
});

test('cache expiry, explicit invalidation and LRU eviction bound index lifetime', async t => {
  const x = await fixture();
  try {
    const other = path.join(x.home, 'other'); await fs.mkdir(other); const otherTools = await projectFiles(other);
    const open = fs.opendir; let opens = 0, now = 0;
    t.mock.method(fs, 'opendir', async (full: string) => { opens++; return open(full); });
    const index = new FileNameIndex({ maxIndexes: 1, maxAgeMs: 100, now: () => now });
    await index.search(x.root, '', x.tools); await index.search(x.root, '', x.tools); assert.equal(opens, 1);
    now = 101; await index.search(x.root, '', x.tools); assert.equal(opens, 2);
    index.clear(x.root); await index.search(x.root, '', x.tools); assert.equal(opens, 3);
    await index.search(other, '', otherTools); await index.search(x.root, '', x.tools); assert.equal(opens, 5);
    index.clear(); await index.search(x.root, '', x.tools); assert.equal(opens, 6);
  } finally { t.mock.restoreAll(); await x.cleanup(); }
});

test('an incomplete index expires even when unvisited directories change', async t => {
  const x = await fixture();
  try {
    await fs.mkdir(path.join(x.root, 'nested'));
    await fs.writeFile(path.join(x.root, 'nested', 'old.ts'), '');
    const open = fs.opendir; let opens = 0, now = 0;
    t.mock.method(fs, 'opendir', async (full: string) => { opens++; return open(full); });
    const index = new FileNameIndex({ maxEntries: 1, now: () => now });
    assert.equal((await index.search(x.root, '', x.tools)).truncated, true); assert.equal(opens, 1);
    await fs.writeFile(path.join(x.root, 'nested', 'new.ts'), '');
    await index.search(x.root, '', x.tools); assert.equal(opens, 1);
    now = 1001; await index.search(x.root, '', x.tools); assert.equal(opens, 2);
  } finally { t.mock.restoreAll(); await x.cleanup(); }
});

test('failed scans are not cached and retry after the directory becomes available', async t => {
  const x = await fixture();
  try {
    await fs.writeFile(path.join(x.root, 'a.ts'), '');
    const open = fs.opendir; let fail = true;
    t.mock.method(fs, 'opendir', async (full: string) => { if (fail) throw Object.assign(new Error('denied'), { code: 'EACCES' }); return open(full); });
    const index = new FileNameIndex();
    await assert.rejects(index.search(x.root, '', x.tools), /denied/); fail = false;
    assert.deepEqual((await index.search(x.root, '', x.tools)).paths, ['a.ts']);
  } finally { t.mock.restoreAll(); await x.cleanup(); }
});

test('model filename search avoids per-file resolution and stops before queued subtrees', async t => {
  const x = await fixture();
  try {
    await fs.mkdir(path.join(x.root, 'nested')); await fs.writeFile(path.join(x.root, 'nested', 'hit.ts'), '');
    await Promise.all(Array.from({ length: 120 }, (_, i) => fs.writeFile(path.join(x.root, `hit${i}.ts`), '')));
    const open = fs.opendir, resolve = x.tools.resolve.bind(x.tools); let opens = 0, resolves = 0;
    const handles: Awaited<ReturnType<typeof fs.opendir>>[] = [];
    t.mock.method(fs, 'opendir', async (full: string) => { opens++; const handle = await open(full); handles.push(handle); return handle; });
    t.mock.method(x.tools, 'resolve', async (relative: string) => { resolves++; return resolve(relative); });
    const result = await x.tools.execute('search_files', { query: 'HIT', mode: 'name' });
    assert.equal(result.split('\n').filter(line => line.endsWith('.ts')).length, 50);
    assert.match(result, /上限/); assert.equal(opens, 1); assert.ok(resolves < 10);
    await assert.rejects(async () => handles[0].read(), { code: 'ERR_DIR_CLOSED' });
  } finally { t.mock.restoreAll(); await x.cleanup(); }
});

test('model content search preserves literal matches and line numbers, skips non-text files, and reads fresh content', async () => {
  const x = await fixture();
  try {
    await fs.mkdir(path.join(x.root, 'src'));
    await fs.writeFile(path.join(x.root, 'src', 'a.txt'), 'First\r\nneedle.* 字面量\r\nneedle.* again\n');
    await fs.writeFile(path.join(x.root, 'src', 'binary.txt'), Buffer.from([0, 1, 2]));
    await fs.writeFile(path.join(x.root, 'src', 'invalid.txt'), Buffer.from([0xff]));
    await fs.writeFile(path.join(x.root, 'src', 'large.txt'), 'needle.*'.repeat(40000));
    await fs.writeFile(path.join(x.root, 'outside.txt'), 'needle.* outside');
    const query = { query: 'needle.*', mode: 'content', path: 'src' };
    const result = await x.tools.execute('search_files', query);
    assert.equal(result, 'src/a.txt:2: needle.* 字面量\r\nsrc/a.txt:3: needle.* again');
    await fs.writeFile(path.join(x.root, 'src', 'a.txt'), 'changed\nneedle.* new');
    assert.equal(await x.tools.execute('search_files', query), 'src/a.txt:2: needle.* new');
    assert.equal(await x.tools.execute('search_files', { ...query, query: 'NEEDLE.*' }), '没有匹配结果');
  } finally { await x.cleanup(); }
});

test('content match cap stops subsequent file reads and cancellation propagates', async t => {
  const x = await fixture();
  try {
    await fs.writeFile(path.join(x.root, 'many.txt'), 'hit\n'.repeat(100));
    await fs.writeFile(path.join(x.root, 'also.txt'), 'hit\n'.repeat(100));
    const read = x.tools.read.bind(x.tools); let contentReads = 0, cancel = false;
    t.mock.method(x.tools, 'read', async (full: string) => {
      if (!full.endsWith('AGENTS.md')) { contentReads++; if (cancel) x.controller.abort(new Error('stop search')); }
      return read(full);
    });
    const result = await x.tools.execute('search_files', { query: 'hit', mode: 'content' });
    assert.equal(result.split('\n').filter(line => line.includes(': hit')).length, 50); assert.equal(contentReads, 1);
    cancel = true;
    await assert.rejects(x.tools.execute('search_files', { query: 'hit', mode: 'content' }), /stop search/);
  } finally { t.mock.restoreAll(); await x.cleanup(); }
});
