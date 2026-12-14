import type { TaskSummary } from '../shared/types';

export type Scope = 'all' | 'tasks' | 'projects' | 'files' | 'actions';
export function parseSearch(value: string, selected: Scope) {
  const raw = value.trim();
  const prefix = selected === 'all' && (raw.startsWith('/') || raw.startsWith('@'));
  const scope: Scope = prefix ? raw[0] === '/' ? 'actions' : 'files' : selected;
  return { scope, query: prefix ? raw.slice(1).trim() : raw };
}

export function matches(query: string, ...fields: string[]) {
  const content = fields.join(' ').toLowerCase();
  return query.toLowerCase().split(/\s+/).every(part => content.includes(part));
}

// Only explicit UI shortcuts can open the launcher. Editor text never invokes actions.
export function shortcut(event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'repeat' | 'isComposing' | 'defaultPrevented'>) {
  if (!event.metaKey || event.ctrlKey || event.altKey || event.repeat || event.isComposing || event.defaultPrevented) return;
  const key = event.key.toLowerCase();
  if (event.shiftKey) return key === 'p' ? 'palette' : undefined;
  switch (key) {
    case 'k': return 'palette';
    case 'p': return 'files';
    case 'n': return 'new';
    case ',': return 'models';
    case 'b': return 'sidebar';
  }
}

export function availableTasks(tasks: TaskSummary[], projectNames: Map<string, string>) {
  // A removed project's history remains on disk. restoreView cannot open it until re-added.
  return tasks.filter(task => !task.projectId || projectNames.has(task.projectId));
}
