import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowRight, CornerDownLeft, FileCode2, Folder, MessageSquare, Search, X, type LucideIcon } from 'lucide-react';
import type { Api, Snapshot, TaskSummary } from '../shared/types';
import { mergeTaskSummaries } from './task-pages';
import { useRemoteResource } from './remote-resource';
import { availableTasks, matches, parseSearch, type Scope } from './quick-search';
import './quick-palette.css';

export type QuickItem = {
  id: string; name: string; icon: LucideIcon; hint?: string; keywords?: string; keys?: string; run: () => void;
};
const scopes = { all: '全部', actions: '操作', tasks: '任务', projects: '项目', files: '文件' };
const placeholders = {
  all: '搜索操作、项目或任务，输入 @ 查文件、/ 查操作',
  actions: '搜索操作，例如 计划、外观、终端',
  tasks: '跨项目搜索未归档任务的标题或用户要求',
  projects: '搜索项目名称或路径',
  files: '按文件名或路径搜索当前项目',
};

type Props = {
  api: Api; state: Snapshot; initial: Scope; projectId: string; canPickFile: boolean;
  actions: QuickItem[]; chooseTask: (task: TaskSummary) => void; chooseProject: (id: string) => void;
  preview: (path: string) => void; close: () => void;
};

export function QuickPalette({ api, state, initial, projectId, canPickFile, actions, chooseTask, chooseProject, preview, close }: Props) {
  const dialog = useRef<HTMLDialogElement>(null), input = useRef<HTMLInputElement>(null);
  const [selected, setSelected] = useState(initial);
  const [value, setValue] = useState('');
  const [focused, setFocused] = useState('');
  const { query, scope } = parseSearch(value, selected);
  const [settled, setSettled] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setSettled(query), 150);
    return () => clearTimeout(timer);
  }, [query]);
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    input.current?.focus();
    return () => node.close();
  }, []);

  const searchTasks = scope === 'tasks' || (scope === 'all' && !!query);
  const searchFiles = scope === 'files' && canPickFile && !!projectId;
  const ready = query === settled;
  const tasks = useRemoteResource(searchTasks && ready ? JSON.stringify([query, state.catalogVersion, state.projects.map(p => p.id)]) : '',
    () => api.taskPage({ query, archived: false, visibleProjectsOnly: true, limit: 30 }));
  const files = useRemoteResource(searchFiles && ready ? JSON.stringify([projectId, query]) : '',
    () => api.searchFiles({ projectId, query }));
  const names = new Map(state.projects.map(p => [p.id, p.name]));
  const items: QuickItem[] = [];
  const addTask = (task: TaskSummary) => items.push({
    id: 'task-' + task.id, name: task.title, icon: MessageSquare,
    hint: [task.status === 'waiting' ? '等待确认' : task.status === 'running' ? '执行中' : '任务', names.get(task.projectId) || '无项目'].join(' · '),
    run: () => chooseTask(task),
  });
  if (scope === 'all' && !query) {
    availableTasks(state.tasks, names).filter(t => t.status === 'waiting').forEach(addTask);
  }
  if (scope === 'all' || scope === 'actions') {
    items.push(...actions.filter(item => matches(query, item.name) || matches(query, item.keywords || '')));
  }
  if (scope === 'projects' || (scope === 'all' && query)) {
    for (const project of [...state.projects, { id: '', name: '无项目', path: '纯对话' }]) {
      if (matches(query, project.name, project.path)) items.push({
        id: 'project-' + project.id, name: project.name, hint: project.path, icon: Folder,
        run: () => chooseProject(project.id),
      });
    }
  }
  if (tasks.value) {
    const live = mergeTaskSummaries(tasks.value.tasks, state.tasks);
    availableTasks(live, names).filter(task => !task.archivedAt).forEach(addTask);
  }
  for (const path of files.value?.paths || []) {
    items.push({ id: 'file-' + path, name: path, hint: '预览', icon: FileCode2, run: () => preview(path) });
  }

  if (query && scope === 'all') {
    const exact = (item: QuickItem) => Number(item.name.toLowerCase() === query.toLowerCase());
    items.sort((a, b) => exact(b) - exact(a));
  }
  const index = Math.max(0, items.findIndex(item => item.id === focused));
  const current = items[index];
  const activeId = current ? 'quick-item-' + index : undefined;
  useLayoutEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' });
  }, [activeId, current?.id]);
  function changeScope(next: Scope) {
    setSelected(next); setValue(query); setFocused(''); input.current?.focus();
  }
  function activate(item: QuickItem) {
    close();
    item.run();
  }

  const error = tasks.error || files.error;
  const loading = !error && ((searchTasks && !tasks.value) || (searchFiles && !files.value));
  const unavailable = scope === 'files' && !searchFiles;
  const more = tasks.value?.next || files.value?.truncated;
  return <dialog ref={dialog} className="quick-palette" aria-label="快速查找"
    onCancel={e => { e.preventDefault(); close(); }} onClick={e => { if (e.target === e.currentTarget) close(); }}>
    <section>
      <header><Search size={18}/>
        <input ref={input} role="combobox" aria-label="搜索操作、项目、任务或文件" aria-expanded="true" aria-autocomplete="list"
          aria-controls="quick-options" aria-activedescendant={activeId} autoComplete="off" spellCheck={false}
          maxLength={200} placeholder={placeholders[scope]} value={value}
          onChange={e => { setValue(e.target.value); setFocused(''); }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              if (current && !e.repeat) activate(current);
            } else if (items.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
              e.preventDefault();
              setFocused(items[(index + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].id);
            }
          }}/>
        <button aria-label="关闭快速查找" onClick={close}><X size={17}/></button>
      </header>
      <nav aria-label="查找范围">{(Object.keys(scopes) as Scope[]).map(key =>
        <button key={key} aria-pressed={scope === key} onClick={() => changeScope(key)}>{scopes[key]}</button>)}</nav>
      <div role="listbox" id="quick-options" aria-label="查找结果">
        {items.map((item, i) => <button key={item.id} id={'quick-item-' + i} role="option" tabIndex={-1}
          aria-selected={i === index} onMouseDown={e => e.preventDefault()} onClick={() => activate(item)}>
          <item.icon size={16}/><span title={item.name}>{item.name}</span>
          {item.hint && <small title={item.hint}>{item.hint}</small>}
          {item.keys ? <kbd>{item.keys}</kbd> : <ArrowRight size={14}/>}
        </button>)}
      </div>
      {error ? <p role="alert">{error} <button onClick={searchTasks ? tasks.retry : files.retry}>重试</button></p>
        : (unavailable || loading || !current || more) && <p role="status">{unavailable
          ? (projectId ? '当前无法添加文件引用，请检查任务状态和引用数量。' : '请先选择项目，再查找文件。')
          : loading ? '正在查找…' : more ? '仅显示部分结果，请缩小搜索范围。' : '没有匹配项，试试其他关键词。'}</p>}
      <footer><span>↑ ↓ 选择</span><span><CornerDownLeft size={12}/> 打开</span><span>Esc 关闭</span></footer>
    </section>
  </dialog>;
}
