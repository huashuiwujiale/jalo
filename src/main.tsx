import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowUp, ArrowRight, ChevronDown, ChevronRight, Code2, CornerDownRight, Cpu, FileCode2, Folder, FolderPlus, GitBranch, LoaderCircle, MessageSquare, Palette, PanelLeft, Plus, Search, Settings2, ShieldCheck, Square, Terminal, Trash2, X } from 'lucide-react';
import { FilePicker, RunPanel, RunResult, modeLabels } from './reliability';
import type { Mode, FileReference, Api, Snapshot, TaskSummary, Project, GitReview, SubmitInput } from '../shared/types';
import { busyStatuses, defaults } from '../shared/types';
import { modelServiceKey, modelServiceName } from '../shared/model-service';
import './style.css';
import { AppearanceProvider, ThemeMenu } from './appearance';
import './context-usage.css';
import { ContinuationDialog } from './continuation-dialog';
import { GitPanel } from './git-panel';
import { CommandPanel } from './command-panel';
import { TimelineRows } from './timeline-rows';
import { StreamingReply } from './streaming-reply';
import { useTaskDetail } from './task-detail';
import { applyUpdate } from '../shared/app-state';
import { TaskProgress, RecoveryPanel } from './task-progress';
import { ContextBudgetNotice, ContextMeter, useContextEstimate } from './context-usage';
import { MentionInput } from './mention-input';
import { referenceName } from './mentions';
import { TaskHistory, RemoveProjectDialog } from './task-history';
import { ApprovalCard } from './approval-card';
import { SettingsDialog, type SettingsPage } from './settings-dialog';
import { QuickPalette, type QuickItem } from './quick-palette';
import { shortcut, type Scope } from './quick-search';
import { PanelToggle, usePanels, WorkspaceLayout } from './workspace-layout';
import { emptySession, emptyView, maxDraftLength, rememberView, restoreView, viewKey, type SessionView } from '../shared/session';
import { maxPromptLength } from '../shared/validation';
import { capturePosition, restorePosition, rememberExpanded } from './session-scroll';
import { useEventHistory } from './event-history';
import { HistoryControls, PlanActions } from './history-controls';
import { ViewSaver } from './view-saver';
import { ModelSelector, type ModelValidation } from './model-selector';
declare global { interface Window { localCode: Api } }
const statusText: Record<TaskSummary['status'], string> = { queued: '排队中', running: '执行中', waiting: '等待确认', completed: '本轮结束', failed: '执行失败', cancelled: '已停止', interrupted: '已中断' };
const api = window.localCode;
const planExecutionPrompt = '按关联计划执行，先重新读取文件，再完成修改和核验。';

function App() {
  const [state, setState] = useState<Snapshot>({ sequence: -1, projects: [], tasks: [], settings: defaults });
  const [projectId, setProjectId] = useState('');
  const [taskId, setTaskId] = useState('');
  const [prompt, setPrompt] = useState('');
  const [draftMode, setMode] = useState<Mode>('execute');
  const [model, setModel] = useState('');
  const [thinking, setThinking] = useState<'auto' | 'on' | 'off'>('auto');
  const [modelValidation, setModelValidation] = useState<ModelValidation>();
  const [references, setReferences] = useState<FileReference[]>([]);
  const [picker, setPicker] = useState<{ path?: string; line?: number }>();
  const [gitReview, setGitReview] = useState<SessionView['gitReview']>();
  const [changeSource, setChangeSource] = useState<'run' | 'git'>('run');
  const [runId, setRunId] = useState('');
  const [searchScope, setSearchScope] = useState<Scope>();
  const [settingsOpen, setSettingsOpen] = useState<SettingsPage>();
  const [continuationOpen, setContinuationOpen] = useState(false);
  const [removingProject, setRemovingProject] = useState<Project>();
  const [tab, setTab] = useState<'changes' | 'terminal'>('changes');
  const [selectedFile, setSelectedFile] = useState('');
  const [error, setError] = useState('');
  const { panels, save: savePanels } = usePanels(setError);
  const [sending, setSending] = useState(false);
  const [referencePending, setReferencePending] = useState(false);
  const [sessionReady, setSessionReady] = useState(false);
  const [viewRevision, setViewRevision] = useState(0);
  const sessions = useRef(emptySession());
  const projectSwitch = useRef(0);
  const currentView = useRef<SessionView>(emptyView(''));
  const pendingPosition = useRef<SessionView['scroll'] | undefined>(undefined);
  const restoredTop = useRef<number | undefined>(undefined);
  const conversation = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);
  const previousScrollTop = useRef(0);
  const expanded = useRef(new Set<string>());
  const expandedGroups = useRef(new Map<string, string[]>());
  const scrollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const saver = useRef<ViewSaver | undefined>(undefined);
  saver.current ??= new ViewSaver(view => api.saveView(view), view => rememberView(sessions.current, view), e => fail(e));
  const [showLatest, setShowLatest] = useState(false);
  const scrollToLatest = (save = true) => {
    const element = conversation.current;
    if (!element) return;
    followLatest.current = true;
    // Scroll this panel only. Smooth scrolling on every token fights user gestures.
    const bottom = Math.max(0, element.scrollHeight - element.clientHeight);
    if (Math.abs(element.scrollTop - bottom) > 1) { element.scrollTop = bottom; restoredTop.current = element.scrollTop; }
    previousScrollTop.current = element.scrollTop;
    setShowLatest(false);
    if (save) rememberCurrent();
  };
  const pauseFollowing = () => {
    followLatest.current = false;
    setShowLatest(true);
    schedulePosition();
  };
  const handleConversationScroll = () => {
    const element = conversation.current;
    if (!element) return;
    const bottom = Math.max(0, element.scrollHeight - element.clientHeight);
    const scrollTop = Math.max(0, Math.min(element.scrollTop, bottom));
    if (restoredTop.current !== undefined) { const ignored = Math.abs(scrollTop - restoredTop.current) < 1; restoredTop.current = undefined; if (ignored) return; }
    const movedUp = scrollTop < previousScrollTop.current - 1;
    const atBottom = bottom - scrollTop <= 4;
    // Resizing or collapsing content can lower scrollTop while still at the bottom.
    if (atBottom) followLatest.current = true;
    else if (movedUp) followLatest.current = false;
    previousScrollTop.current = scrollTop;
    setShowLatest(!followLatest.current);
    schedulePosition();
  };
  const project = state.projects.find(p => p.id === projectId);
  const selected = state.tasks.find(t => t.id === taskId);
  const detail = useTaskDetail(selected, api);
  const task = detail.task;
  const fail = (e: unknown) => setError((e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': Error: /, ''));
  // 保持传给 memo 子组件的回调引用稳定，避免输入打字或无关重渲染导致整条时间线重绘。
  const isFollowing = useCallback(() => followLatest.current, []);
  const handleCorrected = useCallback((top: number) => { restoredTop.current = top; previousScrollTop.current = top; }, []);
  const handleStreamContent = useCallback(() => { if (followLatest.current && !pendingPosition.current) scrollToLatest(false); }, []);
  const history = useEventHistory(task, api, pendingPosition.current?.follow === false ? pendingPosition.current.anchor : undefined, () => {
    if (!pendingPosition.current) { pendingPosition.current = captureCurrent(); setViewRevision(n => n + 1); }
  }, e => fail(e));
  const inspectorVisible = !panels.hideRight;
  const terminalVisible = tab === 'terminal' && inspectorVisible;
  const terminalOutputText = useMemo(() => terminalVisible ? history.events.filter(e => e.kind === 'output').map(e => e.text).join('') : '', [terminalVisible, history.events]);
  const isBusy = !!selected && busyStatuses.includes(selected.status);
  const evaluating = state.evaluations?.some(r => r.status === 'running');
  const composerLocked = !!selected?.archivedAt || (!!selected && (!task || detail.loading || !!detail.error));
  const modelService = modelServiceKey(state.settings);
  const effectiveModel = model || state.settings.model;
  const validatedModel = modelValidation?.service === modelService && modelValidation.model === effectiveModel ? modelValidation : undefined;
  const modelError = validatedModel?.error || '';
  const contextRun = selected?.currentRunId
    ? task?.runs?.find(item => item.id === selected.currentRunId)
    : !isBusy ? task?.runs?.at(-1) : undefined;
  const steerRunId = isBusy && selected?.status !== 'queued' && contextRun?.progress?.phase !== 'stopping' ? contextRun?.id : undefined;
  const run = task?.runs?.find(r => r.id === runId) || task?.runs?.at(-1);
  const mode = gitReview ? 'review' : draftMode;
  const reviewTarget: GitReview | undefined = gitReview ? { path: gitReview.path, version: gitReview.version }
    : mode === 'review' ? run?.gitReview : undefined;
  const outgoingPrompt = !isBusy && gitReview?.template
    ? [gitReview.template, ...(prompt.trim() ? ['补充审查要求\n' + prompt] : [])].join('\n\n')
    : prompt;
  const promptLength = outgoingPrompt.trim().length;
  const promptTooLong = promptLength > maxPromptLength;
  const addSuggestion = (template: string) => {
    const next = prompt ? prompt + '\n\n' + template : template;
    if (next.length > maxDraftLength) { setError('草稿已接近长度上限，无法追加建议。'); return; }
    setPrompt(next);
  };
  const invalidReferences = references.some(r => r.projectId !== projectId);
  const projectBusy = state.tasks.some(t => t.projectId === projectId && busyStatuses.includes(t.status));
  function submissionOptions(planRunId?: string): Omit<SubmitInput, 'prompt' | 'thinking'> {
    return {
      projectId, model: effectiveModel, mode: planRunId ? 'execute' : mode,
      references: planRunId ? [] : references,
      ...(planRunId ? { planRunId } : mode === 'review' ? reviewTarget ? { gitReview: reviewTarget } : run ? { reviewRunId: run.id } : {} : {}),
      ...(taskId ? { taskId } : {}),
    };
  }
  const canEstimate = sessionReady && !!effectiveModel && !modelError && !sending && !isBusy && !composerLocked;
  const composerForecast = useContextEstimate(api,
    canEstimate && !invalidReferences && !referencePending && (mode !== 'review' || !!reviewTarget || !!run)
      ? submissionOptions() : undefined,
    outgoingPrompt, validatedModel?.maxContext, state.settings, selected?.revision);
  const planForecast = useContextEstimate(api,
    canEstimate && !!run?.hasPlan && run.mode === 'plan' && run.status === 'completed' ? submissionOptions(run.id) : undefined,
    planExecutionPrompt, validatedModel?.maxContext, state.settings, selected?.revision);
  function captureCurrent() {
    const scroll = capturePosition(conversation.current, followLatest.current, [...expanded.current], expandedGroups.current);
    expanded.current = new Set(scroll.expanded); return scroll;
  }
  async function returnToLatest() {
    if (!history.hasLater) { scrollToLatest(); return; }
    pendingPosition.current = { ...captureCurrent(), top: 0, follow: true, anchor: undefined, offset: undefined };
    setViewRevision(n => n + 1); await history.loadLatest();
  }
  const thinkingCapability = validatedModel?.thinking;
  const thinkingOn = thinking === 'on' || (thinking === 'auto' && (state.settings.provider !== 'ollama' && state.settings.lmStudioReasoning === 'off' ? false : thinkingCapability?.default !== false));
  const requestThinking = thinkingCapability ? thinking : 'auto';
  function persistView(view: SessionView) {
    saver.current!.schedule(view);
  }
  function schedulePosition() {
    if (!sessionReady || pendingPosition.current) return;
    scrollTimer.current ??= setTimeout(() => { scrollTimer.current = undefined; rememberCurrent(); }, 150);
  }
  function rememberCurrent() {
    clearTimeout(scrollTimer.current); scrollTimer.current = undefined;
    if (!sessionReady || pendingPosition.current) return;
    const view = { ...currentView.current, scroll: captureCurrent() };
    currentView.current = view; persistView(view);
  }
  function openView(view: SessionView, saveCurrent = true) {
    projectSwitch.current++;
    if (saveCurrent) { rememberCurrent(); saver.current!.flush(); }
    currentView.current = view; pendingPosition.current = view.scroll;
    expanded.current = new Set(view.scroll.expanded);
    expandedGroups.current.clear();
    setProjectId(view.projectId); setTaskId(view.taskId); setPrompt(view.prompt); setMode(view.projectId ? view.mode : 'execute'); setModel(view.model ?? ''); setThinking(view.thinking || 'auto'); setModelValidation(undefined); setReferences(view.references); setGitReview(view.gitReview);
    setContinuationOpen(false); setRunId(view.runId); setTab(view.tab); setPicker(undefined); setSelectedFile(''); setError('');
    setViewRevision(value => value + 1);
  }
  useEffect(() => {
    if (!api) { setError('请通过 npm run dev 打开桌面应用；普通浏览器无法访问本地工具。'); return; }
    let initialized = false, disposed = false;
    const buffered: Parameters<typeof applyUpdate>[1][] = [];
    const offState = api.onUpdate(update => {
      if (!initialized) buffered.push(update);
      else setState(previous => applyUpdate(previous, update));
    });
    Promise.all([api.snapshot(), api.loadSession()]).then(([snapshot, saved]) => {
      if (disposed) return;
      const hydrated = buffered.reduce(applyUpdate, snapshot);
      initialized = true; buffered.length = 0;
      sessions.current = saved.state; setState(hydrated); openView(restoreView(saved.state, hydrated), false); setSessionReady(true);
      if (saved.warning) setError(saved.warning);
    }).catch(fail);
    return () => { disposed = true; offState(); };
  }, []);
  useLayoutEffect(() => {
    const element=conversation.current, saved=pendingPosition.current;
    if (!sessionReady || !element || !saved || (taskId && !task) || history.restoring || history.loading) return;
    pendingPosition.current=undefined; followLatest.current=saved.follow;
    previousScrollTop.current=restorePosition(element,saved);restoredTop.current=element.scrollTop;
    setShowLatest(!saved.follow);
    setViewRevision(n => n + 1);
  }, [sessionReady, viewRevision, history.restoring, history.loading, history.events, task?.id]);
  useLayoutEffect(() => {
    if (!sessionReady) return;
    currentView.current = { projectId,taskId,prompt,mode:draftMode,model,thinking,references,gitReview,runId,tab,scroll:pendingPosition.current || currentView.current.scroll };
    persistView(currentView.current);
  }, [sessionReady,viewRevision,projectId,taskId,prompt,draftMode,model,thinking,references,gitReview,runId,tab]);
  useEffect(() => {
    if (!sessionReady) return;
    const flush = () => {
      clearTimeout(scrollTimer.current); scrollTimer.current = undefined;
      saver.current!.close({ ...currentView.current, scroll:pendingPosition.current || captureCurrent() }, view => api.flushView(view));
    };
    window.addEventListener('beforeunload',flush);
    return () => { window.removeEventListener('beforeunload',flush); flush(); };
  },[sessionReady]);
  useLayoutEffect(() => {
    if (followLatest.current && !pendingPosition.current) scrollToLatest(false);
  }, [task?.events.length, task?.events.at(-1)?.id, task?.approval?.id, task?.status]);
  useEffect(() => {
    const element = conversation.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      if (followLatest.current && !pendingPosition.current) scrollToLatest(false);
    });
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    return () => observer.disconnect();
  }, [sessionReady, projectId, taskId, task?.id]);
  const chooseProject = async (id: string) => {
    if (sending || id === projectId || (id && !state.projects.some(p => p.id === id))) return;
    rememberCurrent(); saver.current!.flush();
    const sequence = ++projectSwitch.current;
    const remembered = sessions.current.projectTasks[id]; let next = state;
    if (remembered && !next.tasks.some(t => t.id === remembered)) {
      try { const task = await api.taskSummary(remembered); if (sequence !== projectSwitch.current) return; next = { ...state, tasks: [task, ...state.tasks] }; setState(current => ({ ...current, tasks: [task, ...current.tasks.filter(t => t.id !== task.id)] })); } catch {}
    }
    if (sequence !== projectSwitch.current) return;
    openView(restoreView(sessions.current,next,{projectId:id,taskId:remembered || ''}), false);
  };
  const addProject = async () => { if(sending)return;setSending(true);try { const p = await api.addProject(); if (p) { const snapshot=await api.snapshot();setState(current => current.sequence > snapshot.sequence ? current : snapshot);openView(restoreView(sessions.current,snapshot,{projectId:p.id,taskId:sessions.current.projectTasks[p.id] || ''})); } } catch (e) { fail(e); } finally {setSending(false);} };
  const submit = async (planRunId?: string) => {
    if ((!planRunId && (!promptLength || promptTooLong)) || sending || referencePending) return;
    if (invalidReferences && !planRunId) { setError('存在其他项目的失效引用，请移除或重新选择'); return; }
    if (isBusy && task) {
      setSending(true); setError('');
      try {
        await api.addFollowup({ taskId: task.id, prompt, kind: 'queue', references });
        setPrompt(''); setReferences([]);
      } catch (error) { fail(error); } finally { setSending(false); }
      return;
    }
    if (task?.archivedAt) { setError('请先恢复已归档任务，再继续对话'); return; }
    if (evaluating) { setError('模型能力实测正在运行，请先停止或完成实测'); return; }
    if (!effectiveModel) { setError('请先在聊天框或模型设置中选择模型'); return; }
    if (modelError) { setError(modelError); return; }
    setSending(true); setError('');
    const submitted = { ...currentView.current };
    try {
      const id = await api.submit({ ...submissionOptions(planRunId), thinking: requestThinking, prompt: planRunId ? planExecutionPrompt : outgoingPrompt });
      const next: SessionView = { ...submitted, taskId:id, runId:'', mode:planRunId ? 'execute' : mode, prompt:planRunId ? submitted.prompt : '', references:planRunId ? submitted.references : [], gitReview:undefined, scroll:emptyView(projectId).scroll };
      if(!submitted.taskId)persistView({...next,taskId:'',model:'',thinking:'auto'});
      saver.current!.flush(); openView(next,false);
    } catch (e) { fail(e); }
    finally { setSending(false); }
  };
  const chooseTask = (t: TaskSummary) => { if(sending || t.id===taskId)return; const next = { ...state, tasks: [t, ...state.tasks.filter(old => old.id !== t.id)] }; setState(next); openView(restoreView(sessions.current,next,{projectId:t.projectId,taskId:t.id})); };
  const newTask = () => { if(sending || !taskId)return;openView(restoreView(sessions.current,state,{projectId,taskId:''})); };
  const waitingElsewhere = state.tasks.find(t => t.status === 'waiting' && t.id !== taskId &&
    (!t.projectId || state.projects.some(p => p.id === t.projectId)));
  const canPickFile = !!project && !sending && !referencePending && !composerLocked && references.length < 8;
  const toggleSidebar = () => savePanels({ ...panels, hideLeft: !panels.hideLeft });
  const showPanel = (next: 'changes' | 'terminal') => {
    if (panels.hideRight) savePanels({ ...panels, hideRight: false });
    setTab(next);
  };
  const openSearch = (scope: Scope) => {
    if (!sending && !referencePending) setSearchScope(scope);
  };
  const shortcuts = {
    palette: () => openSearch('all'), files: () => openSearch('files'), new: newTask,
    sidebar: toggleSidebar, models: () => setSettingsOpen('models'),
  };
  const handlers = useRef(shortcuts);
  handlers.current = shortcuts;
  useEffect(() => {
    if (!sessionReady) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const action = shortcut(event);
      if (!action || document.querySelector('dialog[open], [aria-modal=true], .composer-model-menu, :popover-open')) return;
      event.preventDefault();
      handlers.current[action]();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [sessionReady]);
  function quickActions(): QuickItem[] {
    const items: QuickItem[] = [
      { id: 'new', name: '新建任务', keywords: 'new chat', icon: Plus, keys: '⌘N', run: newTask },
      { id: 'models', name: '模型与设置', keywords: 'model settings', icon: Settings2, keys: '⌘,', run: shortcuts.models },
      { id: 'appearance', name: '外观与布局', keywords: 'theme font 主题 字号', icon: Palette, run: () => setSettingsOpen('appearance') },
      { id: 'sidebar', name: panels.hideLeft ? '展开项目侧栏' : '收起项目侧栏', keywords: 'sidebar', icon: PanelLeft, keys: '⌘B', run: toggleSidebar },
      { id: 'add-project', name: '添加项目', keywords: 'open folder', icon: FolderPlus, run: addProject },
    ];
    if (project) {
      items.push(
        { id: 'changes', name: '查看文件修改', keywords: 'diff changes 差异', icon: GitBranch, run: () => { setChangeSource('run'); showPanel('changes'); } },
        { id: 'git', name: '查看 Git 工作区', keywords: 'git diff', icon: GitBranch, run: () => { setChangeSource('git'); showPanel('changes'); } },
        { id: 'terminal', name: '查看终端输出', keywords: 'terminal', icon: Terminal, run: () => showPanel('terminal') },
      );
      if (canPickFile) items.push({ id: 'files', name: '查找项目文件', keywords: 'files 引用', icon: FileCode2, keys: '⌘P', run: shortcuts.files });
      if (!isBusy && !composerLocked && !sending) {
        for (const target of ['plan', 'review', 'execute'] as const) {
          if (target === mode) continue;
          items.push({ id: target, name: '切换到' + modeLabels[target] + '模式', keywords: target, hint: '/' + target,
            icon: target === 'review' ? Search : Code2, run: () => { setMode(target); setGitReview(undefined); } });
        }
      }
    }
    return items;
  }
  if(!sessionReady)return <div className="session-loading" role="status">{error || '正在恢复本地会话…'}{error && <button onClick={()=>window.location.reload()}>重试</button>}</div>;
  return <WorkspaceLayout project={!!project} panels={panels} save={savePanels}>
    <aside className="sidebar" id="projects-panel">
      <div className="traffic-space"/><div className="brand"><span className="brand-mark"><Code2 size={19}/></span><span>Jalo<span className="brand-label">本地编程助手</span></span></div>
      <button className="new-task" disabled={sending} onClick={newTask}><Plus size={17}/>新建任务<span className="keycap">⌘N</span></button>
      <div className="section-label">工作空间<button title="添加项目" onClick={addProject}><FolderPlus size={15}/></button></div>
      <div className="projects">{state.projects.map(p => <div className="project-row" key={p.id}><button className={`project-item ${p.id === projectId ? 'selected' : ''}`} title={p.path} disabled={sending} onClick={() => chooseProject(p.id)}><Folder size={16}/><span>{p.name}</span>{p.id === projectId && <span className="selected-dot"/>}</button><button className="remove-project" title="移除项目（保留文件和历史）" aria-label={`移除项目：${p.name}`} disabled={sending || state.tasks.some(t => t.projectId === p.id && busyStatuses.includes(t.status))} onClick={() => setRemovingProject(p)}><X size={13}/></button></div>)}{!state.projects.length && <button className="empty-project" onClick={addProject}><FolderPlus size={17}/>添加第一个项目</button>}<button className={`project-item${projectId ? '' : ' selected'}`} disabled={sending} onClick={() => chooseProject('')}><MessageSquare size={16}/><span>无项目</span></button></div>
      <TaskHistory key={projectId} catalogVersion={state.catalogVersion} tasks={state.tasks} projectId={projectId} taskId={taskId} choose={chooseTask} disabled={sending} fail={fail}/>
      <div className="sidebar-bottom"><div className="local-badge"><span className="green-dot"/>本地模型 · 本地记录</div><button onClick={() => setSettingsOpen('models')}><Settings2 size={16}/>模型与设置<ChevronRight size={15}/></button></div>
    </aside>
    <main className="workspace">
      <header className="topbar">
        <div className="breadcrumb">
          <PanelToggle side="left" hidden={!!panels.hideLeft} toggle={toggleSidebar}/>
          <Folder size={15}/><span>{project?.name || '无项目'}</span><span className="slash">/</span><strong>{task ? '任务详情' : '新建任务'}</strong>
        </div>
        <div className="topbar-tools">
          {panels.hideLeft && <>
            <button aria-label="新建任务" title="新建任务 (⌘N)" disabled={sending} onClick={newTask}><Plus size={17}/></button>
            <button aria-label="模型与设置" title="模型与设置" onClick={() => setSettingsOpen('models')}><Settings2 size={17}/></button>
          </>}
          {waitingElsewhere && <button className="waiting-task" title={`查看待确认任务 · ${waitingElsewhere.title}`}
            aria-label={`查看待确认任务：${waitingElsewhere.title}`} disabled={sending || referencePending}
            onClick={() => chooseTask(waitingElsewhere)}><ShieldCheck size={15}/>待确认</button>}
          <button className="quick-trigger" aria-label="快速查找" title="快速查找 (⌘K)" disabled={sending || referencePending} onClick={shortcuts.palette}>
            <Search size={16}/><kbd>⌘K</kbd>
          </button>
          <ThemeMenu/>
          {project && <PanelToggle side="right" hidden={!!panels.hideRight} toggle={() => savePanels({ ...panels, hideRight: !panels.hideRight })}/>}
        </div>
      </header>
      <div className="conversation-pane">
      <div className="conversation" key={viewKey(projectId,taskId)} ref={conversation} onScroll={handleConversationScroll} onToggleCapture={event => { if (event.target instanceof HTMLDetailsElement) rememberExpanded(event.target, expanded.current, expandedGroups.current); schedulePosition(); }}
        onWheel={event => { if (event.deltaY < 0) pauseFollowing(); }}
        onKeyDown={event => { if (['ArrowUp', 'PageUp', 'Home'].includes(event.key) || (event.key === ' ' && event.shiftKey)) pauseFollowing(); }}
        onClickCapture={event => { if ((event.target as HTMLElement).closest('summary')) pauseFollowing(); }}
        tabIndex={0} role="region" aria-label="任务对话记录">
        {selected && !task ? <div className="session-loading" role="status">{detail.error || '正在加载任务记录…'}{detail.error && <button onClick={detail.retry}>重试</button>}</div> : !task ? <section className="welcome"><div className="welcome-icon"><Code2 size={31}/><span/></div><div className="eyebrow">YOUR LOCAL WORKSPACE</div><h1>{project ? '把想法，变成代码。' : '开始对话'}</h1>{project ? <><p>连接你自己的模型，在熟悉的项目里开始工作。<br/>从理解代码到完成修改，每一步都清晰可见。</p><div className="suggestions">
          {[{ icon: Folder, title: '了解这个项目', text: '阅读项目结构和 AGENTS.md，介绍技术栈、主要模块与启动方式。暂不修改文件。' }, { icon: Code2, title: '检查一段实现', text: '检查项目的主要入口与核心逻辑，找出一个有明确证据的问题，先说明原因和修改建议。' }, { icon: GitBranch, title: '开始一个改动', text: '我想在这个项目中实现一个功能：' }].map(item => <button key={item.title} onClick={() => addSuggestion(item.text)}><item.icon size={18}/><span>{item.title}</span><ArrowRight size={15}/></button>)}
          </div><div className="welcome-foot"><ShieldCheck size={14}/>项目内自动编辑 · 终端命令逐次确认</div></> : <p>直接向本地模型提问。选择项目后可使用文件和终端工具。</p>}</section> : <div className="timeline"><div className="task-heading"><span className={`status-tag ${task.status}`}>{statusText[task.status]}</span><span>{new Date(task.createdAt).toLocaleString('zh-CN')}</span></div>
          <HistoryControls hasMore={history.hasMore} loading={history.loading} incomplete={task.historyIncomplete} load={() => { pauseFollowing(); void history.loadEarlier(); }}/>
          {detail.error && <div className="task-error" role="alert">任务记录加载失败：{detail.error}<button onClick={detail.retry}>重试</button></div>}
          <TimelineRows events={history.events} busy={isBusy} runId={task.currentRunId} waiting={task.status === 'waiting'} viewport={conversation} position={pendingPosition.current} expanded={expanded} following={isFollowing} corrected={handleCorrected}/>
          {history.hasLater && <div className="history-pagination"><button className="outline" disabled={history.loading} onClick={() => { pauseFollowing(); void history.loadLater(); }}>加载较新记录</button><button className="outline" disabled={history.loading} onClick={() => void returnToLatest()}>回到最新</button></div>}
          {!history.hasLater && task.currentRunId && <StreamingReply key={`${task.id}:${task.currentRunId}`} api={api} taskId={task.id} runId={task.currentRunId} initial={task.stream} onContent={handleStreamContent}/>}
          {project ? <RecoveryPanel task={task} disabled={sending || composerLocked || isBusy} resume={() => setContinuationOpen(true)} inspect={() => { showPanel('changes'); setRunId(task.currentRunId || ''); }} settings={() => setSettingsOpen('models')}/> : task.error && <div className="task-error" role="alert">{task.error}</div>}
          {task.legacy && <p className="inspector-note">历史数据，缺少轮次核验。</p>}
          {run && !busyStatuses.includes(run.status) && <><RunResult run={run}/><PlanActions key={run.id} run={run} load={() => api.planText(task.id, run.id)} disabled={sending || projectBusy || detail.loading || !!task.archivedAt} execute={() => void submit(run.id)}/><ContextBudgetNotice usage={planForecast.usage} subject="按计划执行"/></>}

          </div>}
      </div>
        {task && (showLatest || history.hasLater) && <div className="latest-row"><button className="latest-button" disabled={history.loading} onClick={() => void returnToLatest()}><ChevronDown size={14}/>回到最新</button></div>}
      </div>
      <div className="composer-area">
        {evaluating && <div className="archived-banner"><span>模型能力实测中，完成或停止后可提交任务。</span><button onClick={() => setSettingsOpen('evaluation')}>查看实测</button></div>}
        {task?.archivedAt && <div className="archived-banner"><span>此任务已归档，恢复后可继续对话。</span><button onClick={() => api.archiveTask(task.id, false).catch(fail)}>恢复任务</button></div>}
        {task && <TaskProgress task={task}/>}
        {project && task && !isBusy && <button className="continuation-action" disabled={sending || composerLocked || !!task.archivedAt || !!evaluating || !task.currentRunId} onClick={() => setContinuationOpen(true)}>从最新轮次整理上下文并续接</button>}
        {task?.approval && <ApprovalCard approval={task.approval} onDecision={allow => api.approve(task.id, task.approval!.id, allow).catch(fail)}/>}
        {project && <div className="mode-controls">
          <div className="mode-controls-row">
            <select id="composer-mode" aria-label="任务模式" title="任务模式" value={mode} disabled={sending || composerLocked || isBusy} onChange={e => { setMode(e.target.value as Mode); setGitReview(undefined); }}>
              {Object.entries(modeLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
            <button disabled={!canPickFile} onClick={() => setPicker({})}><FileCode2 size={14}/>引用文件</button>
            <small>{mode === 'execute' ? '项目内自动写入，支持安全回退' : mode === 'plan' ? '只读分析，确认计划后执行' : reviewTarget ? `只读审查 Git 差异：${reviewTarget.path}` : '只审查右侧选定轮次，禁止自动修复'}</small>
            {reviewTarget && <button onClick={() => { if (!gitReview?.template) setMode('execute'); setGitReview(undefined); }} disabled={sending || isBusy}>取消 Git 审查</button>}
          </div>
        </div>}
        {!!references.length && <div className="reference-chips">{references.map((r, i) => <span className={r.projectId !== projectId ? 'invalid' : ''} key={i} title={`${state.projects.find(p => p.id === r.projectId)?.path}/${r.path}`}><button disabled={r.projectId !== projectId || sending} onClick={() => setPicker({ path: r.path })}><FileCode2 size={13}/><span className="reference-name">{referenceName(r.path)}</span>{r.scope === 'file' ? ' · 整个文件' : `:${r.startLine}–${r.endLine}`}{r.projectId !== projectId ? '（项目已切换，引用失效）' : ''}</button><button disabled={sending} aria-label="移除引用" onClick={() => setReferences(references.filter((_, j) => j !== i))}>×</button></span>)}</div>}
        {!!task?.followups?.length && <ul className="followup-list" aria-label="追加要求">
          {task.followups.map(value => <li key={value.id}>
            <CornerDownRight className="followup-icon" size={14} aria-hidden="true"/>
            <span className="followup-prompt" title={value.prompt}>{value.prompt}</span>
            {!!value.references?.length && <small title={value.references.map(ref => ref.path).join('\n')}>{value.references.length} 个文件引用</small>}
            {isBusy && value.kind === 'steer' && <small role="status">等待本轮接收</small>}
            {steerRunId && value.kind === 'queue' && <button type="button" disabled={composerLocked} title="让当前轮次在下一个安全节点处理这条要求"
              onClick={() => api.steerFollowup({ taskId: task.id, runId: steerRunId, id: value.id }).catch(fail)}><CornerDownRight size={13}/>引导</button>}
            {!isBusy && <button type="button" disabled={sending || composerLocked || !!evaluating}
              onClick={() => api.runFollowup(task.id, value.id).catch(fail)}>发送这条</button>}
            {(value.kind === 'queue' || !isBusy) && <button type="button" aria-label="删除追加要求" title="删除追加要求"
              onClick={() => api.cancelFollowup(task.id, value.id).catch(fail)}><Trash2 size={14}/></button>}
          </li>)}
        </ul>}
        <div className={`composer ${composerLocked ? 'busy' : ''}`}><MentionInput key={`${projectId}:${taskId}`} api={api} project={project} placeholder={task?.archivedAt ? '恢复任务后可继续对话' : isBusy ? '输入补充要求，发送后加入队列…' : gitReview?.template ? '补充审查要求（可选）…' : project ? '描述任务，输入 @ 引用文件…' : '向本地模型提问…'} value={prompt} references={references} disabled={composerLocked || sending} canAdd={references.length < 8} onChange={setPrompt} onChoose={ref=>setReferences(old=>[...old.filter(r=>!(r.projectId===ref.projectId && r.path===ref.path)),ref].slice(0,8))} onPending={setReferencePending} submit={()=>void submit()}/><div className="composer-toolbar"><label className="composer-project" title={project?.path || '选择任务所在项目'}><Folder size={13}/><select aria-label="切换任务项目" value={projectId} disabled={sending} onChange={e => chooseProject(e.target.value)}>
          <option value="">无项目</option>
          {state.projects.map(p => <option key={p.id} value={p.id}>{state.projects.filter(other => other.name === p.name).length > 1 ? `${p.name} — ${p.path}` : p.name}</option>)}
        </select><ChevronDown size={12}/></label><div className="composer-actions">
          <ContextMeter key={`context:${viewKey(projectId, taskId)}`} usage={contextRun?.contextUsage} running={isBusy} forecast={composerForecast}/>
          <ModelSelector key={`${projectId}:${taskId}`} api={api} value={model} defaultModel={state.settings.model} service={modelService} requireTools={!!project} disabled={sending || composerLocked || isBusy || !!evaluating} onChange={setModel} onValidation={setModelValidation} settings={() => setSettingsOpen('models')}/>{thinkingCapability && <button type="button" className="composer-thinking" aria-label="切换思考" aria-pressed={thinkingOn} disabled={sending || composerLocked || isBusy || !!evaluating} title="切换本聊天的思考模式；下次发送生效，运行中的任务保持不变" onClick={() => setThinking(thinkingOn ? 'off' : 'on')}>思考{thinkingOn ? '开' : '关'}</button>}{isBusy ? <><button className="send" aria-label="追加到队列" title="追加到队列" disabled={sending || composerLocked || referencePending || invalidReferences || !promptLength || promptTooLong} onClick={() => void submit()}>{sending ? <LoaderCircle size={16} className="spin"/> : <ArrowUp size={16}/>}</button><button className="send stop" aria-label="停止任务" onClick={() => api.stop(selected!.id).catch(fail)}><Square size={14}/></button></> : <><span className="shortcut" title="回车发送，⌘＋回车换行">⌘ ↵ 换行</span><button className="send" aria-label="发送任务" disabled={!promptLength || promptTooLong || sending || referencePending || invalidReferences || composerLocked} onClick={() => submit()}>{sending ? <LoaderCircle size={18} className="spin"/> : <ArrowUp size={19}/>}</button></>}</div></div></div>
        {promptTooLong && <p className="composer-limit" role="status">本次发送的文字有 {promptLength.toLocaleString()} 字符，上限为 {maxPromptLength.toLocaleString()}。请缩短内容后发送。</p>}
        <ContextBudgetNotice usage={composerForecast.usage}/>
        <div className="composer-caption"><ShieldCheck size={12}/>推理由你配置的 {modelServiceName(state.settings)} 提供<span>Jalo / 开发版</span></div>
      </div>
    </main>
    {project && <aside className="inspector" id="task-panel"><header><span>任务工作区</span><span className="inspector-counter">{task?.changes.length || 0} 个文件</span></header><div className="inspector-tabs"><button className={tab === 'changes' ? 'active' : ''} onClick={() => setTab('changes')}><GitBranch size={14}/>修改</button><button className={tab === 'terminal' ? 'active' : ''} onClick={() => setTab('terminal')}><Terminal size={14}/>终端{task?.runs.some(r => r.commands?.some(c => c.status === 'running')) ? ' · 运行中' : ''}</button></div>
      {tab === 'changes' ? <><div className="run-controls"><select aria-label="改动来源" value={changeSource} onChange={e => setChangeSource(e.target.value as 'run' | 'git')}><option value="run">文件工具修改</option><option value="git">Git 工作区</option></select></div>{changeSource === 'git' ? <GitPanel key={projectId} api={api} project={project} visible={inspectorVisible} refreshToken={`${taskId}:${selected?.status || ''}`} locked={sending || projectBusy || composerLocked || !!evaluating} preview={(path, line) => setPicker({ path, line })} review={(target, template) => setGitReview({ ...target, template })}/> : <RunPanel key={projectId + ":" + taskId} project={project} task={task} runId={runId} selectRun={setRunId} locked={projectBusy} visible={inspectorVisible} fail={fail} preview={path => setPicker({ path })}/>}</> : <div className="terminal-panel"><CommandPanel key={`${taskId}:${runId}`} api={api} task={task} runId={runId} visible={terminalVisible}/><div className="terminal-heading"><span className="green-dot"/>zsh <span>只显示本任务输出</span></div>{task && <HistoryControls hasMore={history.hasMore} loading={history.loading} incomplete={task.historyIncomplete} load={() => void history.loadEarlier()}/>}<details><summary>事件流命令输出原文</summary><pre>{terminalOutputText || '已加载记录中暂无命令输出。\n\n每条命令将在确认后运行。'}</pre></details><p>终端修改不计入文件工具差异。</p></div>}
      <div className="runtime-card"><div><Cpu size={15}/><strong>本地运行环境</strong></div><dl><dt>推理服务</dt><dd>{modelServiceName(state.settings)}</dd><dt>执行引擎</dt><dd>独立进程</dd><dt>任务调度</dt><dd>{state.activeId ? '1 个运行中' : '空闲'}{state.tasks.some(t => t.status === 'queued') ? ` · ${state.tasks.filter(t => t.status === 'queued').length} 个排队` : ''}</dd></dl></div>
    </aside>}
    {error && <div className="toast" role="alert"><span>{error}</span><button aria-label="关闭提示" onClick={() => setError('')}><X size={16}/></button></div>}
    {picker && project && <FilePicker key={project.id} project={project} initialPath={picker.path} initialLine={picker.line} initialReference={references.find(r=>r.projectId===project.id && r.path===picker.path)} close={() => setPicker(undefined)} choose={ref => { setReferences(old => [...old.filter(r => !(r.projectId === ref.projectId && r.path === ref.path)), ref].slice(0, 8)); setPicker(undefined); }}/>}
    {continuationOpen && task && <ContinuationDialog key={task.id} api={api} projectId={projectId} taskId={task.id} extraGoal={prompt} model={effectiveModel} modelMaxContext={validatedModel?.maxContext} settings={state.settings} thinking={requestThinking} references={references} composerMode={mode} close={() => setContinuationOpen(false)} resumed={resumedMode => { setContinuationOpen(false); setPrompt(''); setReferences([]); setGitReview(undefined); setRunId(''); setMode(resumedMode); }}/>}
    {searchScope && <QuickPalette key={searchScope} api={api} state={state} initial={searchScope} projectId={projectId}
      canPickFile={canPickFile} actions={quickActions()} chooseTask={chooseTask} chooseProject={chooseProject}
      preview={path => setPicker({ path })} close={() => setSearchScope(undefined)}/>}
    {settingsOpen && <SettingsDialog api={api} state={state} initialPage={settingsOpen} panels={panels} savePanels={savePanels} close={() => setSettingsOpen(undefined)} fail={fail}/>}
    {removingProject && <RemoveProjectDialog project={removingProject} close={() => setRemovingProject(undefined)} fail={fail} removed={() => {
      if (removingProject.id === projectId) { const remaining={...state,projects:state.projects.filter(p=>p.id!==projectId)};openView(restoreView(sessions.current,remaining,{projectId:'',taskId:''})); }
    }}/>}
  </WorkspaceLayout>;
}
createRoot(document.getElementById('root')!).render(<AppearanceProvider><App/></AppearanceProvider>);
