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
  const ancestors = directory.split(path.sep).filter(part => part && part !== '.');
  for (let i = 0; i < ancestors.length; i++) inherited = await directoryRules(access, i ? ancestors.slice(0, i).join(path.sep) : '.', inherited, onDirectory);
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
type Cached = { index?: Index; pending?: Promise<Index>; disposed?: boolean };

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
  private projects = new Map<string, Cached>();
  constructor(private options: { maxEntries?: number; maxProjects?: number; maxAgeMs?: number; now?: () => number; recursiveWatch?: boolean } = {}) {}
  clear(root?: string) {
    for (const [key, entry] of this.projects) if (root === undefined || key === root) {
      entry.disposed = true; release(entry.index); this.projects.delete(key);
    }
  }
  async search(root: string, query: string, access: SearchAccess, limit = 80) {
    let cached = this.projects.get(root);
    if (!cached) { cached = {}; this.projects.set(root, cached); }
    // Refresh LRU position. Each project has at most one scan/validation in flight.
    this.projects.delete(root); this.projects.set(root, cached);
    while (this.projects.size > (this.options.maxProjects ?? 8)) this.clear(this.projects.keys().next().value!);
    if (!cached.pending) {
      const entry = cached;
      entry.pending = this.load(entry.index, access).then(index => { if (entry.disposed) release(index); else entry.index = index; return index; })
        .catch(error => { entry.index = undefined; throw error; }).finally(() => { entry.pending = undefined; });
    }
    const index = await cached.pending, tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean), paths: string[] = [];
    const extensions = tokens.filter(t => t.startsWith('ext:')).map(t => t.slice(4).replace(/^\./, ''));
    const directories = tokens.filter(t => t.startsWith('in:')).map(t => t.slice(3).replace(/\/$/, ''));
    const words = tokens.filter(t => !t.startsWith('ext:') && !t.startsWith('in:'));
    const wordParts = words.map(word => word.split('/').filter(Boolean));
    const extSet = extensions.length ? new Set(extensions) : undefined;
    const filtered = index.files.filter(file => wordParts.every(parts => matchesPath(file.lower, parts)) &&
      (!extSet || extSet.has(file.ext)) &&
      directories.every(dir => file.lower.startsWith(dir + '/')));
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
  private async load(index: Index | undefined, access: SearchAccess): Promise<Index> {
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
      const recursive = (this.options.recursiveWatch ?? process.platform === 'darwin') &&
        watchProjectTree(await access.resolve('.'), next, scanned);
      for await (const file of walkSearchFiles(access, '.', budget, undefined, async full => {
        const info = await fs.lstat(full);
        directories.push({ path: full, stamp: stamp(info) });
        if (!info.isDirectory() || next.dirty) return;
        if (recursive) { scanned.add(full); return; }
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
