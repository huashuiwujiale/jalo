import fs from 'node:fs/promises';
import { watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { directoryRules, ignoredPath, type IgnoreRule } from './search-ignore';

export const searchIgnored = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '.venv', 'coverage']);
export interface SearchAccess { resolve(relative: string): Promise<string> }
export interface SearchBudget { maxEntries: number; visited: number; truncated: boolean }
type DirectoryStamp = { path: string; stamp: string };
const stamp = (info: Awaited<ReturnType<typeof fs.lstat>>) => `${info.dev}:${info.ino}:${info.mode}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;

// A bounded breadth-first walk keeps only one directory handle open. A consumer
// stopping at its result limit closes that handle and never visits queued folders.
export async function* walkSearchFiles(access: SearchAccess, directory: string, budget: SearchBudget, signal?: AbortSignal,
  onDirectory?: (full: string) => Promise<void>) {
  let inherited: IgnoreRule[] = [];
  directory = path.normalize(directory);
  const segments = directory.split(path.sep).filter(part => part && part !== '.');
  if (path.isAbsolute(directory) || segments.includes('..')) throw new Error('请使用项目内的相对目录');
  let parent = '.';
  for (const segment of segments) {
    signal?.throwIfAborted();
    if (searchIgnored.has(segment.toLowerCase())) return;
    // Observe ancestors without enumerating their files. A new .gitignore can
    // change the result even when nothing inside the requested folder changed.
    if (onDirectory) await onDirectory(await access.resolve(parent));
    inherited = await directoryRules(access, parent, inherited, onDirectory);
    parent = path.join(parent, segment);
    if (ignoredPath(inherited, parent, true)) return;
  }
  const pending = [{ directory, rules: inherited }];
  for (let i = 0; i < pending.length; i++) {
    signal?.throwIfAborted();
    if (budget.visited >= budget.maxEntries) { budget.truncated = true; return; }
    let rules: IgnoreRule[], full: string, handle: Awaited<ReturnType<typeof fs.opendir>>;
    try {
      full = await access.resolve(pending[i].directory);
      await onDirectory?.(full);
      rules = await directoryRules(access, pending[i].directory, pending[i].rules, onDirectory);
      handle = await fs.opendir(full);
    } catch (error) {
      signal?.throwIfAborted();
      if (i === 0) throw error;
      budget.truncated = true; // A disappearing or unreadable folder is incomplete.
      continue;
    }
    for await (const entry of handle) {
      signal?.throwIfAborted();
      if (++budget.visited > budget.maxEntries) { budget.truncated = true; return; }
      if (entry.isSymbolicLink() || searchIgnored.has(entry.name)) continue;
      const relative = path.join(pending[i].directory, entry.name);
      if (ignoredPath(rules!, relative, entry.isDirectory())) continue;
      if (entry.isDirectory()) pending.push({ directory: relative, rules: rules! });
      else if (entry.isFile()) yield relative;
    }
  }
}

type IndexFile = { path: string; lower: string; name: string; ext: string };
type Index = { files: IndexFile[]; directories: DirectoryStamp[]; truncated: boolean; builtAt: number;
  dirty: boolean; watchers: Map<string, FSWatcher> };
const pathCollator = new Intl.Collator();
type Cached = { root: string; index?: Index; pending?: Promise<Index>; disposed?: boolean };

function directoryFilter(tokens: string[]) {
  let scope = '.';
  for (const token of tokens) {
    if (!/^in:/i.test(token)) continue;
    const value = token.slice(3);
    if (!value || path.isAbsolute(value) || value.includes('\0') || value.split(path.sep).includes('..')) return;
    const directory = path.normalize(value).replace(/\/+$/, '');
    if (directory === '.') continue;
    const lower = directory.toLowerCase(), existing = scope.toLowerCase();
    if (lower.split(path.sep).some(part => searchIgnored.has(part))) return;
    if (scope === '.' || lower.startsWith(existing + '/')) scope = directory;
    else if (existing !== lower && !existing.startsWith(lower + '/')) return;
  }
  return scope;
}

function matchesPath(file: string, parts: string[]) {
  // Abbreviated components match in path order, allowing omitted directories.
  const segments = file.split('/');
  let next = 0;
  for (const part of parts) {
    while (next < segments.length && !segments[next].includes(part)) next++;
    if (next === segments.length) return false;
    next++;
  }
  return true;
}

function release(index?: Index) {
  if (!index) return;
  index.dirty = true;
  for (const watcher of index.watchers.values()) watcher.close();
  index.watchers.clear();
}

function watchProjectTree(root: string, index: Index, scanned: Set<string>) {
  try {
    const watcher = watch(root, { recursive: true, persistent: false }, (_event, name) => {
      // Only changes in directories visited by the walk can affect this index.
      const full = name && path.resolve(root, name);
      if (!full || full === root || scanned.has(path.dirname(full))) index.dirty = true;
    });
    index.watchers.set(root, watcher);
    watcher.on('error', () => release(index));
    return true;
  } catch { return false; } // Try bounded directory watches on unsupported filesystems.
}

export class FileNameIndex {
  private indexes = new Map<string, Cached>();
  constructor(private options: { maxEntries?: number; maxIndexes?: number; maxAgeMs?: number; now?: () => number; recursiveWatch?: boolean } = {}) {}
  private evict(key: string, entry: Cached) {
    entry.disposed = true;
    release(entry.index);
    this.indexes.delete(key);
  }
  clear(root?: string) {
    for (const [key, entry] of this.indexes) if (root === undefined || root === entry.root) this.evict(key, entry);
  }
  async search(root: string, query: string, access: SearchAccess, limit = 80) {
    const tokens = query.trim().split(/\s+/).filter(Boolean);
    let directory = directoryFilter(tokens);
    if (!directory) return { paths: [], truncated: false };
    if (directory !== '.') {
      try {
        const full = await access.resolve(directory);
        if (!(await fs.lstat(full)).isDirectory()) return { paths: [], truncated: false };
        const actual = path.relative(root, await fs.realpath(full));
        if (actual.normalize('NFC').toLowerCase() !== directory.normalize('NFC').toLowerCase()) {
          throw new Error('搜索目录路径已变化，请重新选择');
        }
        directory = actual;
      } catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code || '')) return { paths: [], truncated: false };
        throw error;
      }
    }
    const key = JSON.stringify([root, directory]);
    const cached: Cached = this.indexes.get(key) || { root };
    // Refresh LRU position. Each scope shares one scan/validation in flight.
    this.indexes.delete(key); this.indexes.set(key, cached);
    while (this.indexes.size > (this.options.maxIndexes ?? 8)) {
      const [oldest, entry] = this.indexes.entries().next().value!;
      this.evict(oldest, entry);
    }
    if (!cached.pending) {
      const entry = cached;
      entry.pending = this.load(entry.index, access, path.join(root, directory), directory).then(index => { if (entry.disposed) release(index); else entry.index = index; return index; })
        .catch(error => { entry.index = undefined; throw error; }).finally(() => { entry.pending = undefined; });
    }
    const index = await cached.pending, terms = tokens.map(token => token.toLowerCase()), paths: string[] = [];
    const extensions = terms.filter(t => t.startsWith('ext:')).map(t => t.slice(4).replace(/^\./, ''));
    const words = terms.filter(t => !t.startsWith('ext:') && !t.startsWith('in:'));
    const wordParts = words.map(word => word.split('/').filter(Boolean));
    const extSet = extensions.length ? new Set(extensions) : undefined;
    const filtered = index.files.filter(file => wordParts.every(parts => matchesPath(file.lower, parts)) &&
      (!extSet || extSet.has(file.ext)));
    // index.files 已按字典序预排，无关键字时直接复用原序；有关键字时先预计算评分再排序。
    const ranked = words.length
      ? filtered.map((file, order) => {
          let partials = 0, score = 0;
          for (const word of words) {
            if (!file.lower.includes(word)) partials++;
            score += file.name === word ? 0 : file.name.startsWith(word) ? 1 : file.name.includes(word) ? 2 : 3;
          }
          return { file, partials, score, order };
        }).sort((a, b) => a.partials - b.partials || a.score - b.score || a.order - b.order).map(item => item.file)
      : filtered;
    let truncated = index.truncated;
    for (const file of ranked) {
      if (paths.length === limit) { truncated = true; break; }
      paths.push(file.path);
    }
    return { paths, truncated };
  }
  private now() { return (this.options.now ?? Date.now)(); }
  private async load(index: Index | undefined, access: SearchAccess, scope: string, directory: string): Promise<Index> {
    // Watch notifications cover changes within one filesystem timestamp tick.
    // Metadata remains a fallback for missed events and replaced directories.
    // Incomplete scans expire sooner, since unvisited folders have no timestamps.
    const maxAge = index?.truncated ? 1000 : (this.options.maxAgeMs ?? 30000);
    if (index && !index.dirty && this.now() - index.builtAt < maxAge) {
      let valid = true;
      for (let i = 0; valid && i < index.directories.length; i += 8) {
        const batch = await Promise.all(index.directories.slice(i, i + 8).map(async directory => {
          try { const info = await fs.lstat(directory.path); return (info.isDirectory() || info.isFile()) && stamp(info) === directory.stamp; }
          catch { return false; }
        }));
        valid = batch.every(Boolean);
      }
      if (valid && !index.dirty) return index;
    }
    release(index);
    const files: Index['files'] = [], directories: DirectoryStamp[] = [];
    const next: Index = { files, directories, truncated: false, builtAt: this.now(), dirty: false, watchers: new Map() };
    const budget = { maxEntries: this.options.maxEntries ?? 10000, visited: 0, truncated: false };
    try {
      const scanned = new Set<string>();
      const preferRecursive = this.options.recursiveWatch ?? process.platform === 'darwin';
      const scopePrefix = scope.endsWith(path.sep) ? scope : scope + path.sep;
      let recursive = false;
      for await (const file of walkSearchFiles(access, directory, budget, undefined, async full => {
        const info = await fs.lstat(full);
        directories.push({ path: full, stamp: stamp(info) });
        if (!info.isDirectory() || next.dirty) return;
        if (full === scope && preferRecursive) recursive = watchProjectTree(scope, next, scanned);
        if (recursive && (full === scope || full.startsWith(scopePrefix))) { scanned.add(full); return; }
        if (next.watchers.has(full)) return;
        // Bound OS handles independently of the traversal budget. If monitoring
        // is unavailable or exceeds this cap, rescan instead of reusing stale data.
        if (next.watchers.size >= 128) { release(next); return; }
        try {
          const watcher = watch(full, { persistent: false }, () => { next.dirty = true; });
          next.watchers.set(full, watcher);
          watcher.on('error', () => release(next));
        } catch { release(next); }
      })) {
        const lower = file.toLowerCase();
        files.push({ path: file, lower, name: path.basename(lower), ext: path.extname(lower).slice(1) });
      }
    } catch (error) { release(next); throw error; }
    files.sort((a, b) => pathCollator.compare(a.path, b.path));
    next.truncated = budget.truncated;
    return next;
  }
}

export const fileNameIndex = new FileNameIndex();
