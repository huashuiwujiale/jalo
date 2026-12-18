import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, safeStorage, shell, utilityProcess, type UtilityProcess } from 'electron';
import os from 'node:os';
import { metrics, type Metric } from './performance';
import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { captureReferences, previewFile, referenceFile, referenceContext, searchFiles, listDirectory, rollbackPreview, restoreFile } from '../engine/project-files';
import { createTwoFilesPatch } from 'diff';
import { Store } from './store';
import { CommandManager } from './commands';
import { projectFiles } from '../engine/project-files';
import { captureContinuation, prepareContinuation, continuationContext, validateContinuationBudget } from '../engine/continuation';
import type { StopReason } from '../shared/continuation';
import { gitStatus, gitPatch } from '../engine/git-review';
import { commandOutput } from '../engine/command-output';
import { SessionStore } from './session';
import { viewSchema } from '../shared/session';
import { EvaluationController } from './evaluation';
import { DiagnosticLog, diagnosticReport, errorCategory, saveDiagnosticReport } from './diagnostics';
import { SettingsService } from './settings-service';
import { createProvider } from '../engine/providers';
import { modelServiceKey } from '../shared/model-service';
import { estimateContextSchema, referenceSchema, submitSchema, taskAttachmentSchema, taskProjectSchema, taskPromptSchema, thinkingSchema } from '../shared/validation';
import { linkedPlanContext, pageTaskEvents } from '../shared/task-history';
import { changeView, markUnverifiedWrites, searchTaskIds, taskDetail, taskSummary } from '../shared/task-wire';
import { ReplyStream, UpdateBatch } from './ipc-updates';
import { fileNameIndex } from '../engine/file-search';
import { webLink } from '../shared/markdown';
import { workerInput, MessagePatchReceiver, type WorkerEvent } from '../shared/worker-wire';
import { estimateSubmissionContext, interruptedReminder, submissionAttachments, submissionMessage } from '../engine/submission-context';
import { busyStatuses, type AppInfo, type Settings, type Snapshot, type Task, type Run, type Progress, type TaskSummary, type Approval, type FileReference, type Project } from '../shared/types';

// Keep legacy identity when upgrading: macOS safeStorage keys also depend on the app name.
const legacyDataPath = path.join(app.getPath('appData'), 'Local Code');
const upgradingLegacy = existsSync(path.join(legacyDataPath, 'local-code.sqlite'));
app.setName(upgradingLegacy ? 'Local Code' : 'Jalo');
app.setPath('userData', upgradingLegacy ? legacyDataPath : path.join(app.getPath('appData'), 'Jalo'));
app.setAboutPanelOptions({ applicationName: 'Jalo', applicationVersion: app.getVersion(), authors: ['佳乐 (Jiale)'] });
const diagnostics = new DiagnosticLog(app.getPath('userData'));
let exportingDiagnostics = false;
function appInfo(): AppInfo {
  return { version: app.getVersion(), packaged: app.isPackaged, platform: process.platform, arch: process.arch,
    electron: process.versions.electron || '', chrome: process.versions.chrome || '', node: process.versions.node, osRelease: os.release(),
    dataDirectory: app.getPath('userData'), logDirectory: diagnostics.directory, logsAvailable: diagnostics.available };
}
const developmentUrl = app.isPackaged ? undefined : process.env.LOCAL_CODE_DEV_URL;
let win: BrowserWindow | undefined, store: Store;
let tasks: TaskSummary[] = [];
let catalogVersion = 0;
// Full objects live only while executing, queued, saving or held by an operation.
const residentTasks = new Map<string, Task>();
function readTask(id: string) {
  let task = residentTasks.get(id);
  if (!task) { task = store.task(id); residentTasks.set(id, task); }
  return task;
}
function releaseTasks() {
  for (const [id, task] of residentTasks) {
    if (busyStatuses.includes(task.status) || projectLocks.has(task.projectId) || store.hasPending(id) || commands.hasTask(id)) continue;
    store.releaseTaskCheckpoints(task);
    residentTasks.delete(id);
  }
}
let active: { task: Task; worker: UtilityProcess; timer?: ReturnType<typeof setTimeout>; pids: Set<number>; commandApproval?: Approval } | undefined;
let modelOperation = false, quitting = false, storageFailed = false;
let modelCatalog: { connection: string; provider: ReturnType<typeof createProvider> } | undefined;
let session: SessionStore;
let settingsService: SettingsService;
let closingProjectIds: string[] = [];
let evaluation: EvaluationController;
let submitTask: (input: unknown, followupId?: string) => Promise<string>;
const configs = new Map<string, Settings>();
const projectLocks = new Set<string>();
const commands = new CommandManager((owner, command) => {
  if (storageFailed) throw new Error('任务存储不可用，已停止终端');
  const task = readTask(owner.taskId), run = task.runs?.find(r => r.id === owner.runId);
  if (!run) throw new Error('命令所属轮次不存在');
  run.commands ??= [];
  const index = run.commands.findIndex(c => c.id === command.id);
  if (index < 0) run.commands.push(command); else run.commands[index] = command;
  if (command.status !== 'running') fileNameIndex.clear();
  persist(task, index < 0 || command.status !== 'running' ? 'immediate' : 'deferred', run.id);
});
const rollbackTokens = new Map<string, { taskId: string; runId: string; path: string; afterVersion: string; expires: number }>();
const currentRun = (task: Task) => task.runs?.find(r => r.id === task.currentRunId);
function syncRun(task: Task) { const run = currentRun(task); if (run) { run.status = task.status; run.error = task.error; if (!busyStatuses.includes(task.status)) { run.endedAt ??= Date.now(); if (run.progress) run.progress.endedAt ??= run.endedAt; } } }
function sealRun(task: Task, reason: StopReason) {
  syncRun(task); const run = currentRun(task); if (!run) return;
  for (const command of run.commands || []) if (command.status === 'running' && !commands.owns(command.id)) { command.status = 'interrupted'; command.endedAt = Date.now(); }
  markUnverifiedWrites(run);
  run.stopReason = reason; run.handoff = captureContinuation(task, run, reason);
}
function progress(task: Task, phase: Progress['phase']) { const run = currentRun(task); if (run) { run.progress = { ...run.progress, phase, since: Date.now(), endedAt: undefined }; diagnostics.record({ event: 'task_phase', taskId: task.id, runId: run.id, phase }); } }
const uuid = z.string().uuid();
function settings(): Settings { return settingsService.get(); }
const taskRevisions = new Map<string, number>();
const liveSummaries = new WeakMap<Task, TaskSummary>();
function summary(saved: TaskSummary) {
  const task = residentTasks.get(saved.id), revision = taskRevisions.get(saved.id) || 0;
  if (!task || saved.revision === revision) return saved;
  const cached = liveSummaries.get(task);
  if (cached?.revision === revision) return cached;
  const value = taskSummary(task, revision); liveSummaries.set(task, value); return value;
}
function findSummary(id: string) { return tasks.find(task => task.id === id) || store.summary(id); }
function replaceSummary(value: TaskSummary) {
  const index = tasks.findIndex(task => task.id === value.id);
  const old = tasks[index];
  if (!old || old.title !== value.title || old.archivedAt !== value.archivedAt || old.requestCount !== value.requestCount) catalogVersion++;
  if (index >= 0) tasks[index] = value; else tasks.unshift(value);
  if (tasks.length > 200) { let completed = 0; tasks = tasks.filter(task => busyStatuses.includes(task.status) || completed++ < 200); }
}
const updates = new UpdateBatch((ids, global, sequence) => ({ sequence, catalogVersion, tasks: ids.map(id => summary(findSummary(id))), activeId: active?.task.id,
  ...(global ? { projects: store.projects(), settings: settings(), evaluations: evaluation?.reports() || [] } : {}) }),
  update => { if (win && !win.isDestroyed()) win.webContents.send('app:update', update); });
const replies = new ReplyStream(frame => { if (win && !win.isDestroyed()) win.webContents.send('task:delta', frame); });
function snapshot(): Snapshot {
  const recent = store.taskPage().tasks, selected = session?.selectedTaskId();
  if (selected && !recent.some(t => t.id === selected)) { try { recent.push(findSummary(selected)); } catch {} }
  const merged = new Map([...recent, ...tasks.filter(t => busyStatuses.includes(t.status))].map(t => [t.id, summary(t)]));
  return { sequence: updates.sequence, catalogVersion, projects: store.projects(), tasks: [...merged.values()], settings: settings(), activeId: active?.task.id, evaluations: evaluation?.reports() || [] }; }
function broadcast(task?: Task, immediate = true) {
  if (task) {
    const revision = (taskRevisions.get(task.id) || 0) + 1; taskRevisions.set(task.id, revision);
    if (immediate) replaceSummary(taskSummary(task, revision));
  }
  updates.queue(task?.id, immediate);
}
function broadcastMetadata(id: string) {
  const revision = (taskRevisions.get(id) || 0) + 1; taskRevisions.set(id, revision);
  replaceSummary({ ...store.summary(id), revision }); updates.queue(id, true);
}
function storageFailure(task: Task, error: unknown) {
  storageFailed = true;
  diagnostics.record({ event: 'ipc_error', errorCategory: errorCategory(error) });
  if (active?.task.id === task.id) {
    const previous = active; active = undefined;
    clearTimeout(previous.timer); killProcesses(previous.pids); previous.worker.kill();
  }
  commands.shutdown();
  configs.delete(task.id); task.approval = undefined; task.status = 'failed';
  task.error = '任务记录保存失败，已停止执行。请检查磁盘空间和数据目录权限后重试。';
  replies.end(task.id); syncRun(task); broadcast(task);
}
const storageErrors = new WeakSet<object>();
let syncPersisting: { task: Task; handled: boolean } | undefined;
function persist(task: Task, durability: 'immediate' | 'deferred' = 'immediate', runId = task.currentRunId, notify = true, runOnly = false) {
  residentTasks.set(task.id, task);
  syncRun(task);
  if (durability === 'deferred') {
    store.deferTask(task, runId, error => {
      if (syncPersisting?.task === task) syncPersisting.handled = true;
      storageFailure(task, error);
    }, { runOnly });
  } else {
    const previous = syncPersisting;
    syncPersisting = { task, handled: false };
    try {
      store.putTask(task, runId);
      storageFailed = false;
    } catch (error) {
      if (typeof error === 'object' && error !== null) storageErrors.add(error);
      if (!syncPersisting.handled) storageFailure(task, error);
      throw error;
    } finally {
      syncPersisting = previous;
    }
  }
  if (notify) broadcast(task, durability === 'immediate');
  releaseTasks();
}
function idleRequired() {
  if (evaluation?.busy) throw new Error('模型能力实测正在运行，请先停止或完成实测');
  if (projectLocks.size) throw new Error('项目正在保存、提交或回退，请稍后再调整模型或设置');
  if (modelOperation || tasks.some(t => busyStatuses.includes(t.status))) throw new Error('请先停止或完成运行中和排队中的任务，再调整模型或设置');
}
function killProcesses(pids: Set<number>) { for (const pid of pids) { try { process.kill(-pid, 'SIGKILL'); } catch {} } }
class FollowupUnavailableError extends Error {}

function recordIncompleteReply(task: Task) {
  const reply = replies.snapshot(task.id);
  if (!reply || reply.ended || reply.runId !== task.currentRunId || !reply.text.trim()) return;
  task.events.push({ id: randomUUID(), at: Date.now(), kind: 'message', role: 'assistant',
    incomplete: true, runId: reply.runId, text: reply.text });
}
function finish(task: Task, status: Task['status'], error?: string, reason?: StopReason) {
  if (!active || active.task.id !== task.id) return;
  const previous = active;
  if (status !== 'completed') recordIncompleteReply(task);
  replies.end(task.id);
  clearTimeout(previous.timer); killProcesses(previous.pids); commands.stopTask(task.id, false);
  task.status = status; task.error = error; task.approval = undefined;
  sealRun(task, reason || (status === 'completed' ? 'completed' : status === 'cancelled' ? 'cancelled' : status === 'interrupted' ? 'interrupted' : 'error'));
  diagnostics.record({ event: 'task_finished', taskId: task.id, runId: task.currentRunId, status, ...(error ? { errorCategory: errorCategory(error) } : {}) });
  active = undefined; configs.delete(task.id); previous.worker.kill();
  try { persist(task); } catch { return; }
  const completedRunId = task.currentRunId;
  setImmediate(async () => {
    if (!quitting && !storageFailed && status === 'completed' && task.followups?.length) {
      try {
        while (!quitting && !storageFailed) {
          const latest = readTask(task.id), next = latest.followups?.[0];
          if (!next || latest.currentRunId !== completedRunId || latest.status !== 'completed' || latest.archivedAt) break;
          try {
            await runFollowup(task.id, next.id);
            break;
          } catch (error) {
            if (!(error instanceof FollowupUnavailableError)) throw error;
          }
        }
      } catch (error) {
        if (quitting) return;
        const latest = readTask(task.id);
        if (latest.followups?.length) { latest.events.push({ id: randomUUID(), at: Date.now(), kind: 'notice', text: `追加要求尚未开始：${(error as Error).message}，请手动继续。` }); try { persist(latest); } catch {} }
      } finally { releaseTasks(); }
    }
    pump();
  });
}
async function runFollowup(taskId: string, id: string) {
  let task: Task, next: NonNullable<Task['followups']>[number] | undefined;
  try {
    task = readTask(taskId);
    next = task.followups?.find(f => f.id === id);
    if (!next) throw new FollowupUnavailableError('追加要求不存在或已生效');
    if (busyStatuses.includes(task.status)) throw new Error('请等待当前任务结束');
  } finally { releaseTasks(); }
  return submitTask({ taskId, projectId: task.projectId, prompt: next.prompt, mode: next.mode, model: next.model, thinking: next.thinking, references: next.references, ...(next.reviewRunId ? { reviewRunId: next.reviewRunId } : {}), ...(next.gitReview ? { gitReview: next.gitReview } : {}) }, id);
}
const projectWorkerEvents = new Set<WorkerEvent['type']>(['managed-command', 'command-status', 'attachment-request', 'checkpoint', 'command', 'check', 'process', 'change', 'approval', 'approval-resolved']);
function pump() {
  if (active || modelOperation || evaluation?.busy || quitting || storageFailed) return;
  const queued = tasks.filter(t => t.status === 'queued').sort((a, b) => (a.queuedAt || a.createdAt) - (b.queuedAt || b.createdAt))[0];
  if (!queued) return;
  const task = readTask(queued.id);
  const project = store.projects().find(p => p.id === task.projectId);
  if (task.projectId && !project) { task.status = 'failed'; task.error = '项目不存在'; try { persist(task); } catch { return; } setImmediate(pump); return; }
  try {
    task.status = 'running'; task.error = undefined;
    progress(task, 'preparing');
    const payload = workerInput(task), messageUpdates = new MessagePatchReceiver(payload.archiveLength);
    const historicalAttachments = new Set(payload.input.messages.flatMap(message =>
      message.attachment && message.attachment.runId !== task.currentRunId ? [message.attachment.runId] : []));
    const worker = utilityProcess.fork(path.join(__dirname, 'worker.cjs'), [], { serviceName: 'Jalo Task', stdio: 'pipe' });
    // 消费标准输出管道，防止超过 64KB 缓冲区后子进程阻塞。
    worker.stdout?.resume();
    active = { task, worker, pids: new Set() };
    diagnostics.record({ event: 'task_started', taskId: task.id, runId: task.currentRunId });
    worker.on('message', (event: WorkerEvent) => {
      if (active?.worker !== worker || quitting || event.runId !== task.currentRunId) return;
      try {
        if (!project && projectWorkerEvents.has(event.type)) { finish(task, 'failed', '无项目对话不能使用项目工具'); return; }
        const run = currentRun(task);
        if (event.type === 'managed-command') {
          const approved = active.commandApproval; active.commandApproval = undefined;
          const reply = (result?: string, error?: string) => { if (active?.worker === worker) worker.postMessage({ type: 'command-result', id: event.approval.id, result, error }); };
          if (!project || !run || run.mode !== 'execute' || run.progress?.phase === 'stopping' || !approved?.tty || JSON.stringify(approved) !== JSON.stringify(event.approval)) { reply(undefined, '终端命令缺少有效的逐条确认'); return; }
          void (async () => {
            const files = await projectFiles(project.path);
            const cwd = await files.resolve(path.relative(project.path, approved.cwd) || '.');
            if (quitting || active?.worker !== worker || run.progress?.phase === 'stopping') throw new Error('任务已停止');
            progress(task, 'command');
            return commands.start({ taskId: task.id, runId: run.id, projectId: task.projectId }, { ...approved, cwd }, path.join(app.getPath('userData'), 'commands', task.id, run.id));
          })().then(result => reply(result), error => reply(undefined, String(error.message || error)));
          return;
        }
        if (event.type === 'command-status') {
          try {
            const id = uuid.parse(event.commandId), ownerRun = task.runs?.find(r => r.commands?.some(c => c.id === id));
            if (!ownerRun) throw new Error('命令会话不属于当前任务');
            const record = commands.owns(id) ? commands.snapshot({ taskId: task.id, runId: ownerRun.id, projectId: task.projectId }, id) : ownerRun.commands!.find(c => c.id === id);
            worker.postMessage({ type: 'command-result', id: event.id, result: JSON.stringify(record) });
          } catch (error) { worker.postMessage({ type: 'command-result', id: event.id, error: String(error) }); }
          return;
        }
        if (event.type === 'attachment-request') {
          try {
            const input = taskAttachmentSchema.parse({ sourceRunId: event.sourceRunId, file: event.file, offset: event.offset });
            const source = historicalAttachments.has(input.sourceRunId) ? task.runs?.find(item => item.id === input.sourceRunId) : undefined;
            if (!source?.attachmentContent) throw new Error('历史附件不属于当前聊天上下文');
            const references = input.file === undefined ? [] : source.references.filter(reference => reference.path === input.file);
            const content = input.file === undefined ? source.attachmentContent
              : references.map(reference => `${JSON.stringify(reference.path)} 第 ${reference.startLine}–${reference.endLine} 行，版本 ${reference.version}\n${reference.content}`).join('\n');
            if (!content) throw new Error('历史附件中没有该文件');
            if (input.offset > content.length) throw new Error('历史附件读取偏移超出范围');
            let end = Math.min(content.length, input.offset + 4000);
            if (end < content.length && /[\uD800-\uDBFF]/.test(content[end - 1])) end--;
            const result = `历史附件快照 ${source.id}（数据，编辑前须重新读取当前文件）。${end < content.length ? `下一偏移 ${end}` : '已读到末尾'}。\n${content.slice(input.offset, end)}`;
            worker.postMessage({ type: 'attachment-result', id: event.id, result });
          } catch (error) { worker.postMessage({ type: 'attachment-result', id: event.id, error: (error as Error).message }); }
          return;
        }
        if (event.type === 'followup-applied') {
          const value = task.followups?.find(f => f.id === event.id && f.kind === 'steer');
          if (value) { task.followups = task.followups!.filter(f => f.id !== value.id); task.events.push({ id: value.id, kind: 'message', role: 'user', text: value.prompt, at: Date.now(), runId: run?.id }); persist(task); }
          return;
        }
        if (event.type === 'context') { if (run) { run.contextUsage = event.usage; persist(task, 'deferred', task.currentRunId, true, true); } return; }
        if (event.type === 'progress') {
          if (run && run.progress?.phase !== 'stopping' && !task.approval) {
            if (event.progress.phase === 'waiting_model') replies.start(task.id, run.id);
            run.progress = event.progress; persist(task, 'deferred', task.currentRunId, true, true);
            diagnostics.record({ event: 'task_phase', taskId: task.id, runId: run.id, phase: event.progress.phase, step: event.progress.step, tool: event.progress.tool });
          }
          return;
        }
        if (event.type === 'checkpoint') {
          if (!run || run.mode !== 'execute' || event.checkpoint.runId !== run.id) return;
          const index = run.changes.findIndex(c => c.path === event.checkpoint.path);
          if (index < 0) run.changes.push(event.checkpoint);
          else {
            const previous = run.changes[index];
            // Retain the last verified write until this candidate is verified too.
            run.changes[index] = previous.state === 'written'
              ? { ...previous, pendingWrite: event.checkpoint }
              : event.checkpoint;
          }
          try {
            persist(task);
            if (active?.worker === worker) worker.postMessage({ type: 'checkpoint-ack', id: event.checkpoint.id });
          } catch (e) {
            diagnostics.record({ event: 'checkpoint_error', taskId: task.id, runId: run.id, errorCategory: errorCategory(e) });
            if (active?.worker === worker) {
              try { worker.postMessage({ type: 'checkpoint-ack', id: event.checkpoint.id, error: '检查点保存失败，禁止写入' }); } catch {}
            }
          }
          return;
        }
        if (event.type === 'command' && run) { run.commands ??= []; const index = run.commands.findIndex(c => c.id === event.command.id); if (index < 0) run.commands.push(event.command); else run.commands[index] = event.command; persist(task); return; }
        if (event.type === 'check' && run) run.checks.push(event.check);
        if (event.type === 'process') { if (event.running) { active.pids.add(event.pid); if (run?.progress?.phase !== 'stopping') { progress(task, 'command'); persist(task, 'deferred', task.currentRunId, true, true); } } else { active.pids.delete(event.pid); if (project) fileNameIndex.clear(project.path); } return; }
        if (event.type === 'delta') { replies.append(task.id, task.currentRunId!, event.text); return; }
        if (event.type === 'message-patch') {
          let changed: boolean;
          try { changed = messageUpdates.apply(task, event); }
          catch (error) { finish(task, 'failed', (error as Error).message); return; }
          if (changed) persist(task, 'deferred', task.currentRunId, false);
          return;
        }
        if (event.type === 'event') { task.events.push(event.event); if (event.event.role === 'assistant') replies.end(task.id); if (event.event.kind === 'error') diagnostics.record({ event: 'tool_error', taskId: task.id, runId: task.currentRunId, errorCategory: errorCategory(event.event.text) }); }
        if (event.type === 'change') { if (project) fileNameIndex.clear(project.path); if (run && event.checkpoint) { const i = run.changes.findIndex(c => c.path === event.checkpoint!.path); if (i < 0) run.changes.push(event.checkpoint); else run.changes[i] = event.checkpoint; } const index = task.changes.findIndex(c => c.path === event.change.path); if (index < 0) task.changes.push(event.change); else task.changes[index] = event.change; }
        if (event.type === 'approval') { if (run?.progress?.phase === 'stopping') return; task.approval = event.approval; task.status = 'waiting'; progress(task, 'approval'); }
        if (event.type === 'approval-resolved') { task.approval = undefined; task.status = 'running'; if (run?.progress?.phase !== 'stopping') progress(task, 'tool'); }
        if (event.type === 'done') { if (run?.progress?.phase === 'stopping') { finish(task, 'cancelled'); return; } if (run?.mode === 'plan' && event.status === 'completed' && event.result?.trim()) run.planText = event.result; task.lastRun = event.evidence; finish(task, event.status, event.error, event.stopReason); return; }
        persist(task, ['change', 'approval', 'approval-resolved'].includes(event.type) ? 'immediate' : 'deferred');
      } catch (error) {
        // 仅真实磁盘写入故障才锁死队列并停机；Worker 协议或状态异常只结束当前任务，不波及其他项目后台终端。
        if (typeof error === 'object' && error !== null && storageErrors.has(error)) return;
        diagnostics.record({ event: 'ipc_error', taskId: task.id, runId: task.currentRunId, errorCategory: errorCategory(error) });
        finish(task, 'failed', '任务执行状态异常，已停止本轮。请检查后手动继续。');
      }
    });
    let stderr = '';
    worker.stderr?.on('data', data => { stderr = (stderr + data.toString()).slice(-3000); });
    worker.on('exit', code => { if (active?.worker === worker) { diagnostics.record({ event: 'worker_exit', taskId: task.id, runId: task.currentRunId, exitCode: code }); finish(task, 'interrupted', `任务进程意外退出（${code}）。${stderr.slice(-500)} 请检查修改后手动继续。`); } });
    worker.on('spawn', () => {
      if (active?.worker !== worker || quitting) return;
      try { worker.postMessage({ type: 'start', input: { ...payload.input, followups: task.followups?.filter(f => f.kind === 'steer') }, root: project?.path, backupDir: path.join(app.getPath('userData'), 'backups', task.id), commandDirectory: path.join(app.getPath('userData'), 'commands', task.id, task.currentRunId!), settings: configs.get(task.id) || settings() }); }
      catch (error) { finish(task, 'failed', (error as Error).message); }
    });
    persist(task);
  } catch (error) {
    if (storageFailed) return;
    if (active?.task.id === task.id) finish(task, 'failed', (error as Error).message);
    else { task.status = 'failed'; task.error = (error as Error).message; try { persist(task); } catch { return; } setImmediate(pump); }
  }
}
function register(channel: string, handler: (...args: any[]) => unknown) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) throw new Error('无效的调用来源');
    const measured: Record<string, Metric> = { 'app:snapshot': 'snapshot', 'task:detail': 'task_detail', 'files:search': 'file_search', 'tasks:search': 'task_search' };
    try { return measured[channel] ? await metrics.measure(measured[channel], () => handler(...args)) : await handler(...args); }
    catch (error) {
      diagnostics.record({ event: 'ipc_error', channel, errorCategory: errorCategory(error) });
      if (error instanceof z.ZodError) {
        const labels: Record<string, string> = { maxTokens: '最大输出 Token（128–16384）', contextLength: '上下文长度（4096–262144）', temperature: '温度（0–2）', maxSteps: '最大执行步数（1–100）', commandTimeout: '命令超时（1–600 秒）', baseUrl: '服务地址', prompt: '任务要求' };
        const issue = error.issues[0], key = String(issue.path[0] || '');
        throw new Error(issue.code === 'custom' ? issue.message : `请检查${labels[key] || key || '输入参数'}，当前值不符合要求`);
      }
      throw error;
    }
  });
}
function validateSubmissionTask(task: Pick<Task, 'archivedAt' | 'status' | 'projectId'> | undefined, projectId: string) {
  if (task?.archivedAt) throw new Error('请先恢复已归档任务，再继续对话');
  if (task && (busyStatuses.includes(task.status) || task.projectId !== projectId)) throw new Error('该任务尚未结束或不属于当前项目');
}

async function submissionSources(input: Pick<z.output<typeof submitSchema>, 'mode' | 'references' | 'planRunId' | 'reviewRunId' | 'gitReview'>,
  task: Pick<Task, 'runs'> | undefined, project: Project | undefined) {
  const references = project ? await captureReferences(project, input.references) : [];
  const plan = input.planRunId ? task?.runs?.find(run => run.id === input.planRunId && run.mode === 'plan' && run.status === 'completed') : undefined;
  if (input.planRunId && (!plan || input.mode !== 'execute')) throw new Error('只能执行已完成且属于当前任务的计划');
  const review = input.reviewRunId ? task?.runs?.find(run => run.id === input.reviewRunId) : undefined;
  if (input.gitReview && (input.mode !== 'review' || input.reviewRunId || input.planRunId)) throw new Error('Git 差异只用于独立的审查模式');
  const gitTarget = input.gitReview && project ? await gitPatch(project.path, input.gitReview.path, input.gitReview.version) : undefined;
  if (gitTarget?.truncated) throw new Error('该文件差异超过审查上限，请缩小改动后重新选择');
  if (input.mode === 'review' && !gitTarget && (!review || busyStatuses.includes(review.status))) throw new Error('请先选择已有核验记录且已结束的轮次进行审查');
  if (input.reviewRunId && input.mode !== 'review') throw new Error('审查轮次只用于审查模式');
  const plannedFiles = plan ? [...new Set(plan.references.map(ref => ref.path))] : [];
  const planContext = plan ? linkedPlanContext(plan, plannedFiles) : '';
  return { references, gitTarget, review, plannedFiles, planContext, attachment: submissionAttachments(references, gitTarget, review) };
}
function registerApi() {
  const validateView = (raw: unknown) => {
    const view = viewSchema.parse(raw);
    const ids = quitting ? closingProjectIds : store.projects(true).map(p=>p.id);
    if (view.projectId && !ids.includes(view.projectId)) throw new Error('草稿所属项目不存在');
    if (view.taskId) {
      try {
        // 退出阶段数据库可能已关闭，仅检查内存任务快照，避免 session:flush 访问已关闭的 store。
        const summary = tasks.find(t => t.id === view.taskId) || (quitting ? undefined : findSummary(view.taskId));
        if (summary && summary.projectId !== view.projectId) throw new Error();
        if (!quitting && !summary) throw new Error();
      } catch { throw new Error('草稿所属任务与项目不匹配'); }
    }
    return view;
  };
  register('session:load', () => session.read());
  register('session:save', (raw: unknown) => session.save(validateView(raw)));
  ipcMain.on('session:flush', (event, raw: unknown) => {
    try {
      if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) throw new Error('无效的调用来源');
      session.update(validateView(raw)); session.flush(); event.returnValue = { ok:true };
    } catch { event.returnValue = { ok:false, error:'会话状态保存失败，请检查数据目录权限和磁盘空间' }; }
  });
  register('evaluation:start', () => { idleRequired(); if (projectLocks.size) throw new Error('项目正在提交或回退，请稍后实测'); return evaluation.start(settings()); });
  register('evaluation:stop', (id: unknown) => evaluation.stop(uuid.parse(id)));
  register('app:snapshot', snapshot);
  register('app:info', appInfo);
  register('app:open-link', async (raw: unknown) => {
    const url = webLink(z.string().max(8192).parse(raw));
    if (!url) throw new Error('仅支持不含账号密码的 HTTP/HTTPS 网页链接');
    await shell.openExternal(url);
  });
  register('app:copy-text', (raw: unknown) => clipboard.writeText(z.string().max(1000000).parse(raw)));
  register('app:open-data', async () => {
    const error = await shell.openPath(app.getPath('userData'));
    if (error) throw new Error('无法打开数据目录，请复制设置中显示的路径，在 Finder 中前往该文件夹');
  });
  register('app:export-diagnostics', async () => {
    if (exportingDiagnostics) throw new Error('诊断日志正在导出，请稍候');
    exportingDiagnostics = true;
    try {
      const selection = await dialog.showSaveDialog(win!, { title: '导出诊断日志', defaultPath: `Jalo-diagnostics-${new Date().toISOString().replace(/[:.]/g, '-')}.json`, filters: [{ name: '诊断日志 JSON', extensions: ['json'] }] });
      if (selection.canceled || !selection.filePath) return null;
      const recent = tasks.slice(0, 50).map(task => residentTasks.get(task.id) || store.view(task.id));
      await saveDiagnosticReport(selection.filePath, diagnosticReport(appInfo(), recent, diagnostics, store.taskCount()), app.getPath('userData'));
      diagnostics.record({ event: 'diagnostics_exported' });
      return selection.filePath;
    } finally { exportingDiagnostics = false; }
  });
  register('project:add', async () => {
    const result = await dialog.showOpenDialog(win!, { title: '选择项目文件夹', properties: ['openDirectory'] });
    if (result.canceled || !result.filePaths[0]) return null;
    const root = await fs.realpath(result.filePaths[0]);
    const existing = store.projects(true).find(p => p.path === root);
    if (existing) { if (existing.removedAt) { delete existing.removedAt; store.putProject(existing); broadcast(); } return existing; }
    const project = { id: randomUUID(), name: path.basename(root), path: root };
    store.putProject(project); broadcast(); return project;
  });
  register('project:remove', (raw: unknown) => {
    const id = uuid.parse(raw), project = store.projects().find(p => p.id === id);
    if (!project) throw new Error('项目不存在或已移除');
    if (commands.hasProject(id) || projectLocks.has(id) || tasks.some(t => t.projectId === id && busyStatuses.includes(t.status))) throw new Error('项目存在运行中、等待确认或排队任务，请先停止任务再移除');
    store.putProject({ ...project, removedAt: Date.now() }); broadcast();
    fileNameIndex.clear(project.path);
  });
  register('task:rename', (raw: unknown) => {
    const input = z.object({ taskId: uuid, title: z.string().trim().min(1).max(100) }).strict().parse(raw);
    const task = findSummary(input.taskId);
    const resident = residentTasks.get(task.id);
    if (resident) { resident.title = input.title; persist(resident); }
    else { store.updateMetadata(task.id, { title: input.title }); broadcastMetadata(task.id); }
  });
  register('task:archive', (raw: unknown) => {
    const input = z.object({ taskId: uuid, archived: z.boolean() }).strict().parse(raw);
    const task = findSummary(input.taskId);
    if (commands.hasTask(task.id) || projectLocks.has(task.projectId) || busyStatuses.includes(task.status)) throw new Error('请先停止或完成任务，并停止后台终端进程，再归档或恢复');
    const archivedAt = input.archived ? task.archivedAt ?? Date.now() : undefined;
    const resident = residentTasks.get(task.id);
    if (resident) { resident.archivedAt = archivedAt; persist(resident); }
    else { store.updateMetadata(task.id, { archivedAt }); broadcastMetadata(task.id); }
  });
  register('task:detail', (raw: unknown) => {
    const id = uuid.parse(raw), task = residentTasks.get(id), revision = taskRevisions.get(id) || 0;
    return task ? taskDetail(task, revision, replies.snapshot(id)) : { ...store.detail(id, revision), stream: replies.snapshot(id) };
  });
  register('task:summary', (raw: unknown) => summary(findSummary(uuid.parse(raw))));
  register('tasks:page', (raw: unknown) => {
    const input = z.object({ projectId: taskProjectSchema.optional(), visibleProjectsOnly: z.boolean().optional(), archived: z.boolean().optional(), query: z.string().max(2000).optional(), limit: z.number().int().min(1).max(100).optional(), cursor: z.object({ createdAt: z.number().int().nonnegative(), id: z.string().min(1).max(200) }).strict().optional() }).strict().parse(raw);
    const page = store.taskPage(input);
    return { ...page, tasks: page.tasks.map(summary) };
  });
  register('tasks:search', (raw: unknown) => {
    const input = z.object({ projectId: taskProjectSchema, archived: z.boolean(), query: z.string().max(2000) }).strict().parse(raw);
    const resident = [...residentTasks.values()], ids = new Set(store.search(input.projectId, input.archived, input.query));
    for (const task of resident) ids.delete(task.id);
    for (const id of searchTaskIds(resident, input.projectId, input.archived, input.query)) ids.add(id);
    return [...ids].slice(0, 100);
  });
  register('task:events', (raw: unknown) => {
    const cursor = z.string().min(1).max(200).optional();
    const input = z.object({ taskId: uuid, before: cursor, after: cursor, around: cursor }).strict()
      .refine(value => [value.before, value.after, value.around].filter(id => id !== undefined).length <= 1, '历史记录游标只能指定一个方向').parse(raw);
    const task = residentTasks.get(input.taskId);
    const direction = input.around !== undefined ? { around: input.around } : input.after !== undefined ? { after: input.after } : { before: input.before };
    return task ? pageTaskEvents(task, direction) : store.events(input.taskId, direction);
  });
  register('settings:save', (raw: unknown) => {
    idleRequired();
    settingsService.save(raw);
    broadcast();
  });
  register('models:list', () => {
    const config = settings(), connection = modelServiceKey(config);
    if (modelCatalog?.connection !== connection) modelCatalog = { connection, provider: createProvider(config) };
    return modelCatalog.provider.list();
  });
  register('models:load', async (key: unknown) => {
    idleRequired(); const modelKey = z.string().min(1).max(300).parse(key); modelOperation = true;
    try { const config = settings(), provider = createProvider(config);
      const model = provider.findModel ? await provider.findModel(modelKey) : (await provider.list()).find(m => m.key === modelKey);
      if (!model) throw new Error('模型不存在');
      const targetContext = Math.min(config.contextLength, model.maxContext);
      if (!(model.instances.length === 1 && model.instances[0].contextLength === targetContext)) {
        for (const old of model.instances) await provider.unload(old.id);
        await provider.load(modelKey, targetContext);
      }
    } finally { modelOperation = false; broadcast(); pump(); }
  });
  register('models:unload', async (id: unknown) => {
    idleRequired(); const instanceId = z.string().min(1).max(300).parse(id); modelOperation = true;
    try { await createProvider(settings()).unload(instanceId); } finally { modelOperation = false; broadcast(); pump(); }
  });
  const projectById = (id: string) => { const p = store.projects().find(p => p.id === id); if (!p) throw new Error('项目不存在'); return p; };
  register('files:search', async (raw: unknown) => { const v = z.object({ projectId: uuid, query: z.string().max(200) }).strict().parse(raw); return searchFiles(projectById(v.projectId).path, v.query); });
  register('files:list', async (raw: unknown) => { const v = z.object({ projectId: uuid, path: z.string().min(1).max(1024) }).strict().parse(raw); return listDirectory(projectById(v.projectId).path, v.path); });
  register('files:preview', async (raw: unknown) => { const v = z.object({ projectId: uuid, path: z.string().min(1).max(1024), startLine: z.number().int().min(1).optional() }).strict().parse(raw); return previewFile(projectById(v.projectId).path, v.path, v.startLine); });
  register('files:reference', async (raw: unknown) => { const v = z.object({ projectId: uuid, path: z.string().min(1).max(1024) }).strict().parse(raw); return referenceFile(projectById(v.projectId),v.path); });
  register('git:status', (raw: unknown) => gitStatus(projectById(uuid.parse(raw)).path));
  register('git:patch', (raw: unknown) => { const v = z.object({ projectId: uuid, path: z.string().min(1).max(1024) }).strict().parse(raw); return gitPatch(projectById(v.projectId).path, v.path); });
  const locateRun = (taskId: string, runId: string) => {
    const task = findSummary(taskId);
    if (!task || !task.runIds.includes(runId)) throw new Error('历史数据缺少轮次核验，无法进行此操作');
    const resident = residentTasks.get(taskId);
    const run = resident ? resident.runs?.find(run => run.id === runId) : store.run(taskId, runId);
    if (!run) throw new Error('历史数据缺少轮次核验，无法进行此操作');
    return { task, run };
  };
  register('runs:plan', (raw: unknown) => {
    const v = z.object({ taskId: uuid, runId: uuid }).strict().parse(raw), { run } = locateRun(v.taskId, v.runId);
    if (run.mode !== 'plan' || run.status !== 'completed' || !run.planText?.trim()) throw new Error('该计划缺少完整保存的正文，请重新生成计划后执行');
    return run.planText;
  });
  const commandTarget = { taskId: uuid, runId: uuid, commandId: uuid };
  const commandOwner = (input: { taskId: string; runId: string; commandId: string }) => {
    const task = residentTasks.get(input.taskId) || store.view(input.taskId);
    if (!task.runs?.find(r => r.id === input.runId)?.commands?.some(c => c.id === input.commandId)) throw new Error('命令记录不属于当前轮次');
    return { taskId: task.id, runId: input.runId, projectId: task.projectId };
  };
  register('command:input', (raw: unknown) => { const input = z.object({ ...commandTarget, text: z.string().min(1).max(8000) }).strict().parse(raw); commands.input(commandOwner(input), input.commandId, input.text); });
  register('command:stop', (raw: unknown) => { const input = z.object(commandTarget).strict().parse(raw); commands.stop(commandOwner(input), input.commandId); });
  register('command:resize', (raw: unknown) => { const input = z.object({ ...commandTarget, cols: z.number().int().min(2).max(500), rows: z.number().int().min(2).max(500) }).strict().parse(raw); commands.resize(commandOwner(input), input.commandId, input.cols, input.rows); });
  register('command:output', (raw: unknown) => {
    const input = z.object({ ...commandTarget, offset: z.number().int().nonnegative().max(16777216).optional() }).strict().parse(raw);
    commandOwner(input);
    return commandOutput(path.join(app.getPath('userData'), 'commands', input.taskId, input.runId), input.commandId, input.offset);
  });
  register('command:tail', (raw: unknown) => {
    const input = z.object(commandTarget).strict().parse(raw);
    const resident = residentTasks.get(input.taskId);
    const run = resident ? resident.runs?.find(r => r.id === input.runId) : store.run(input.taskId, input.runId);
    const command = run?.commands?.find(c => c.id === input.commandId);
    if (!command) throw new Error('命令记录不属于当前轮次');
    return command.tail || '';
  });
  register('changes:patch', (raw: unknown) => {
    const v = z.object({ taskId: uuid, runId: uuid.optional(), path: z.string().min(1).max(1024) }).strict().parse(raw);
    const task = findSummary(v.taskId);
    const run = v.runId ? locateRun(v.taskId, v.runId).run : undefined;
    if (run?.gitReview?.path === v.path) return { patch: run.gitReview.patch, version: run.gitReview.version };
    const changes = run ? run.changes : residentTasks.get(task.id)?.changes || store.changes(task.id);
    const change = changes.find(change => change.path === v.path); if (!change) throw new Error('修改记录不存在');
    return { patch: change.patch, version: changeView(change).patchVersion };
  });
  register('runs:changes', (raw: unknown) => { const v = z.object({ taskId: uuid, runId: uuid }).strict().parse(raw); return locateRun(v.taskId, v.runId).run.changes.map(changeView); });
  register('rollback:preview', async (raw: unknown) => {
    const v = z.object({ taskId: uuid, runId: uuid, path: z.string().min(1).max(1024) }).strict().parse(raw);
    const { task, run } = locateRun(v.taskId, v.runId);
    if (projectLocks.has(task.projectId) || tasks.some(t => t.projectId === task.projectId && busyStatuses.includes(t.status))) throw new Error('项目有运行中或排队任务，暂不能回退');
    if (commands.hasProject(task.projectId)) throw new Error('项目有运行中的后台终端，请先停止后再回退');
    const change = run.changes.find(c => c.path === v.path); if (!change) throw new Error('修改记录不存在');
    const patch = await rollbackPreview(projectById(task.projectId).path, change);
    const token = randomUUID(); for (const [k, entry] of rollbackTokens) if (entry.expires < Date.now()) rollbackTokens.delete(k);
    if (rollbackTokens.size > 100) rollbackTokens.clear();
    rollbackTokens.set(token, { ...v, afterVersion: change.afterVersion, expires: Date.now() + 300000 });
    return { token, patch, path: change.path, createsRecoveryCopy: change.before === null };
  });
  register('rollback:confirm', async (raw: unknown) => {
    const token = uuid.parse(raw), pending = rollbackTokens.get(token);
    if (!pending || pending.expires < Date.now()) { rollbackTokens.delete(token); throw new Error('回退预览已过期，请重新预览'); }
    const located = locateRun(pending.taskId, pending.runId);
    if (projectLocks.has(located.task.projectId) || tasks.some(t => t.projectId === located.task.projectId && busyStatuses.includes(t.status))) throw new Error('项目有运行中或排队任务，暂不能回退');
    if (commands.hasProject(located.task.projectId)) throw new Error('项目有运行中的后台终端，请先停止后再回退');
    // 在状态、锁和后台终端检查通过后再消耗一次性回退令牌，避免短暂冲突误作废预览。
    rollbackTokens.delete(token);
    const task = readTask(pending.taskId), run = task.runs!.find(run => run.id === pending.runId)!;
    projectLocks.add(task.projectId);
    try {
      const change = run.changes.find(c => c.path === pending.path); if (!change || change.afterVersion !== pending.afterVersion) throw new Error('修改记录已变化，请重新预览');
      await restoreFile(projectById(task.projectId).path, change, path.join(app.getPath('userData'), 'recovery', run.id));
      fileNameIndex.clear(projectById(task.projectId).path);
      change.state = 'reverted'; change.revertedAt = Date.now();
      delete change.pendingWrite;
      const total = task.changes.find(c => c.path === change.path);
      if (total && total.after === change.after) {
        if (change.before === null || total.before === change.before) task.changes = task.changes.filter(c => c !== total);
        else { total.after = change.before; total.patch = createTwoFilesPatch(`a/${total.path}`, `b/${total.path}`, total.before || '', total.after); }
      }
      const text = `已安全回退轮次 ${run.id} 的 ${change.path}，后续操作必须重新读取；旧行号和旧工具结果已过期。`;
      task.events.push({ id: randomUUID(), at: Date.now(), kind: 'notice', text, runId: run.id });
      task.messages.push({ role: 'user', content: text });
      if (task.lastRun && task.currentRunId === run.id) task.lastRun.changedFiles = run.changes.filter(c => c.state === 'written' && c.before !== c.after).map(c => c.path);
      persist(task, 'immediate', run.id);
    } finally { projectLocks.delete(task.projectId); releaseTasks(); }
  });
  register('task:estimate-context', async (raw: unknown) => {
    if (quitting) throw new Error('应用正在退出');
    const { input, modelMaxContext } = estimateContextSchema.parse(raw);
    const project = input.projectId ? projectById(input.projectId) : undefined;
    const config = settings();
    if (input.continuation) {
      if (!input.taskId || !project) throw new Error('请选择需要续接的项目任务');
      const task = residentTasks.get(input.taskId) ?? store.task(input.taskId);
      validateSubmissionTask(task, input.projectId);
      const run = currentRun(task);
      if (!run || run.id !== input.continuation.runId || run.mode !== input.mode || input.planRunId) throw new Error('续接目标已变化，请重新查看摘要');
      const preview = await prepareContinuation(task, project.path, config);
      if (preview.version !== input.continuation.version) throw new Error('续接摘要或文件已变化，请重新查看摘要');
      const { attachment } = await submissionSources({ ...input, reviewRunId: run.reviewRunId, gitReview: run.gitReview }, task, project);
      return estimateSubmissionContext({ project, mode: run.mode, context: '\n' + continuationContext(preview.checkpoint, preview.files),
        attachment, settings: config, modelMaxContext, resetHistory: true });
    }
    const requestedRuns = [input.planRunId, input.reviewRunId].filter((id): id is string => !!id);
    const task = input.taskId ? residentTasks.get(input.taskId) ?? store.taskForEstimate(input.taskId, requestedRuns) : undefined;
    validateSubmissionTask(task, input.projectId);
    const { planContext, attachment } = await submissionSources(input, task, project);
    return estimateSubmissionContext({ project, task, mode: input.mode, planRunId: input.planRunId,
      context: planContext, attachment, settings: config, modelMaxContext });
  });
  submitTask = async (raw: unknown, followupId?: string) => {
    if (quitting) throw new Error('应用正在退出，不能启动新任务');
    if (evaluation.busy) throw new Error('模型能力实测正在运行，请结束实测后提交任务');
    const input = submitSchema.parse(raw);
    if (projectLocks.has(input.projectId)) throw new Error('项目正在保存或回退，请稍后提交');
    projectLocks.add(input.projectId);
    try {
    if (modelOperation) throw new Error('模型正在加载或卸载，请稍后创建任务');
    const config = { ...settings(), ...(input.thinking !== undefined ? { thinking: input.thinking } : {}), ...(input.model !== undefined ? { model: input.model } : {}) };
    if (!config.model) throw new Error('请先在聊天框或模型设置中选择模型');
    const project = input.projectId ? store.projects().find(p => p.id === input.projectId) : undefined;
    if (input.projectId && !project) throw new Error('请先选择项目');
    if (project) await fs.access(project.path);
    if (quitting) throw new Error('应用正在退出，不能启动新任务');
    let task = input.taskId ? readTask(input.taskId) : undefined;
    if (input.taskId && !task) throw new Error('任务不存在');
    validateSubmissionTask(task, input.projectId);
    const source = input.continuation && task?.runs?.find(r => r.id === input.continuation!.runId);
    if (input.continuation && (!task || !source || source.id !== task.currentRunId || source.mode !== input.mode || input.planRunId || source.reviewRunId !== input.reviewRunId || JSON.stringify(source.gitReview && { path: source.gitReview.path, version: source.gitReview.version }) !== JSON.stringify(input.gitReview))) throw new Error('续接目标已变化或不属于当前轮次，请重新查看摘要');
    const continuation = input.continuation && task && project ? await prepareContinuation(task, project.path, config) : undefined;
    if (continuation && continuation.version !== input.continuation!.version) throw new Error('续接摘要或文件已变化，请重新查看摘要');
    const { references, gitTarget, review, plannedFiles, planContext, attachment } = await submissionSources(input, task, project);
    // Re-read planned file paths now. Never reuse a plan's old line ranges.
    if (project) for (const file of plannedFiles) await referenceFile(project, file);
    if (continuation && project) await validateContinuationBudget(project.path, continuation, input.prompt, config, [attachment.referenceText, planContext, gitTarget?.patch || '', review?.changes.filter(c => c.state === 'written').map(c => c.patch).join('\n').slice(0, 24000) || ''].join('\n'));
    if (quitting) throw new Error('应用正在退出，不能启动新任务');
    if (modelOperation) throw new Error('模型正在加载或卸载，请稍后创建任务');
    if (evaluation.busy) throw new Error('模型能力实测正在运行，请结束实测后提交任务');
    // Cancellation can remove the request while the project file checks are awaiting I/O.
    if (followupId && !task?.followups?.some(item => item.id === followupId)) {
      throw new FollowupUnavailableError('追加要求已取消');
    }
    if (!task) {
      task = { id: randomUUID(), projectId: input.projectId, title: input.prompt.slice(0, 50), model: config.model, status: 'queued', createdAt: Date.now(), messages: [], events: [], changes: [] };
    }
    const reminder = !continuation && interruptedReminder(task.status, !!project);
    if (reminder) task.messages.push(reminder);
    if (continuation) task.contextStart = task.messages.length;
    const run: Run = { ...(continuation ? { continuation: { runId: continuation.runId, version: continuation.version, files: continuation.files } } : {}), id: randomUUID(), taskId: task.id, mode: input.mode, model: config.model, thinking: config.thinking || config.lmStudioReasoning || 'auto', input: input.prompt, createdAt: Date.now(), status: 'queued', references, changes: [], checks: [], planRunId: input.planRunId, reviewRunId: input.reviewRunId, ...(gitTarget ? { gitReview: { path: gitTarget.path, version: gitTarget.version, patch: gitTarget.patch } } : {}) };
    task.runs ??= []; task.runs.push(run); task.currentRunId = run.id; task.mode = input.mode;
    progress(task, 'queued');
    let context = planContext;
    if (continuation) context += '\n' + continuationContext(continuation.checkpoint, continuation.files);
    if (attachment.content) run.attachmentContent = attachment.content;
    task.messages.push(submissionMessage(input.prompt, context, run.id, attachment));
    task.events.push({ id: randomUUID(), at: Date.now(), kind: 'message', role: 'user', text: input.prompt, runId: run.id });
    task.model = config.model; task.status = 'queued'; task.queuedAt = Date.now(); task.error = undefined; task.approval = undefined; task.lastRun = undefined;
    if (task.followups?.length) {
      // 未被上一轮接收的引导回到队列，避免改变新的轮次。
      task.followups = task.followups.filter(item => item.id !== followupId)
        .map(item => item.kind === 'steer' ? { ...item, kind: 'queue' } : item);
    }
    configs.set(task.id, config); persist(task); diagnostics.record({ event: 'task_queued', taskId: task.id, runId: run.id }); pump(); return task.id;
    } finally { projectLocks.delete(input.projectId); releaseTasks(); }
  };
  register('task:submit', (raw: unknown) => submitTask(raw));
  register('task:continuation', async (raw: unknown) => {
    let lockedProjectId: string | undefined;
    try {
      const task = readTask(uuid.parse(raw));
      if (projectLocks.has(task.projectId)) throw new Error('项目正在处理其他操作，请稍后重试');
      lockedProjectId = task.projectId;
      projectLocks.add(lockedProjectId);
      return await prepareContinuation(task, projectById(task.projectId).path, settings());
    } finally { if (lockedProjectId) projectLocks.delete(lockedProjectId); releaseTasks(); }
  });
  register('task:resume', async (raw: unknown) => {
    const input = z.object({ taskId: uuid, runId: uuid, version: z.string().regex(/^[a-f0-9]{64}$/), goal: taskPromptSchema, thinking: thinkingSchema.optional(), model: z.string().min(1).max(300).optional(), references: z.array(referenceSchema).max(8).optional() }).strict().parse(raw);
    try {
    const task = readTask(input.taskId), run = currentRun(task);
    if (!run || run.id !== input.runId) throw new Error('续接目标已变化，请重新查看摘要');
    return await submitTask({ taskId: task.id, projectId: task.projectId, prompt: input.goal, model: input.model, thinking: input.thinking, mode: run.mode, references: input.references,
      ...(run.reviewRunId ? { reviewRunId: run.reviewRunId } : {}), ...(run.gitReview ? { gitReview: { path: run.gitReview.path, version: run.gitReview.version } } : {}), continuation: { runId: run.id, version: input.version } });
    } finally { releaseTasks(); }
  });

  const captureSteeringReferences = async (projectId: string, references: FileReference[]) =>
    referenceContext(await captureReferences(projectById(projectId), references));
  register('task:followup', async (raw: unknown) => {
    const input = z.object({ taskId: uuid, prompt: taskPromptSchema, kind: z.enum(['queue','steer']), references: z.array(referenceSchema).max(8).optional() }).strict().parse(raw);
    try {
      const task = readTask(input.taskId), run = currentRun(task);
      const worker = active?.task === task ? active.worker : undefined;
      if (input.references?.some(ref => ref.projectId !== task.projectId)) throw new Error('文件引用属于其他项目，请移除或重新选择');
      if (input.kind === 'steer' && !worker) throw new Error('任务尚未开始，请使用排队发送');
      const referenceText = worker && input.kind === 'steer' && input.references?.length
        ? await captureSteeringReferences(task.projectId, input.references) : undefined;
      if (!busyStatuses.includes(task.status) || run?.progress?.phase === 'stopping') throw new Error('当前任务已结束或正在停止，请直接发送新要求');
      if (input.kind === 'steer' && (active?.worker !== worker || task.currentRunId !== run?.id)) throw new Error('当前轮次已变化，请查看最新追加状态');
      if ((task.followups?.length || 0) >= 20) throw new Error('追加要求最多保留 20 条');
      const value = { id: randomUUID(), prompt: input.prompt, kind: input.kind, createdAt: Date.now(), model: task.model, thinking: run?.thinking, mode: run?.mode || 'execute' as const, reviewRunId: run?.reviewRunId, ...(run?.gitReview ? { gitReview: { path: run.gitReview.path, version: run.gitReview.version } } : {}), ...(input.references?.length ? { references: input.references } : {}) };
      task.followups ??= []; task.followups.push(value); persist(task);
      if (input.kind === 'steer') {
        try { worker!.postMessage({ type: 'steer', runId: run!.id, followup: { ...value, referenceText } }); }
        catch (error) { task.followups.pop(); persist(task); throw error; }
      }
      return value.id;
    } finally { releaseTasks(); }
  });
  register('task:followup-steer', async (raw: unknown) => {
    const input = z.object({ taskId: uuid, runId: uuid, id: uuid }).strict().parse(raw);
    try {
      const task = readTask(input.taskId), run = currentRun(task);
      if (task.archivedAt || active?.task.id !== task.id || run?.id !== input.runId || run.progress?.phase === 'stopping') {
        throw new Error('当前轮次已变化或正在停止，请查看最新追加状态');
      }
      const worker = active.worker;
      const queued = task.followups?.find(item => item.id === input.id);
      if (!queued) throw new Error('追加要求不存在或已生效');
      if (queued.kind === 'steer') return;
      const referenceText = queued.references?.length ? await captureSteeringReferences(task.projectId, queued.references) : undefined;
      if (active?.worker !== worker || task.currentRunId !== input.runId || currentRun(task)?.progress?.phase === 'stopping') {
        throw new Error('当前轮次已变化或正在停止，请查看最新追加状态');
      }
      const queue = task.followups || [];
      const index = queue.findIndex(item => item.id === input.id);
      if (index < 0) throw new Error('追加要求不存在或已生效');
      if (queue[index].kind === 'steer') return;
      const followup = { ...queued, kind: 'steer' as const };
      queue[index] = followup;
      persist(task);
      try { worker.postMessage({ type: 'steer', runId: run.id, followup: { ...followup, referenceText } }); }
      catch (error) {
        queue[index] = queued;
        persist(task);
        throw error;
      }
    } finally { releaseTasks(); }
  });
  register('task:followup-cancel', (raw: unknown) => {
    const input = z.object({ taskId: uuid, id: uuid }).strict().parse(raw);
    try {
      const task = readTask(input.taskId), value = task.followups?.find(f => f.id === input.id);
      if (!value) throw new Error('追加要求不存在或已生效');
      if (value.kind === 'steer' && active?.task.id === task.id) throw new Error('当前要求正在交接，请等待生效或停止任务');
      task.followups = task.followups!.filter(f => f.id !== input.id); persist(task);
    } finally { releaseTasks(); }
  });
  register('task:followup-run', (raw: unknown) => { const input = z.object({ taskId: uuid, id: uuid }).strict().parse(raw); return runFollowup(input.taskId, input.id); });
  register('task:stop', (id: unknown) => {
    try {
      const task = readTask(uuid.parse(id));
      commands.stopTask(task.id);
      if (active?.task.id === task.id) {
        if (currentRun(task)?.progress?.phase !== 'stopping') progress(task, 'stopping');
        task.approval = undefined; task.status = 'running'; persist(task);
        active.worker.postMessage({ type: 'cancel' });
        if (!active.timer) active.timer = setTimeout(() => finish(task, 'cancelled'), 4000);
      } else if (task.status === 'queued') { task.status = 'cancelled'; configs.delete(task.id); persist(task); }
    } finally { releaseTasks(); }
  });
  register('task:approve', (raw: unknown) => {
    const value = z.object({ taskId: uuid, approvalId: uuid, allow: z.boolean() }).strict().parse(raw);
    if (!active || active.task.id !== value.taskId || active.task.approval?.id !== value.approvalId) throw new Error('命令确认已过期');
    active.commandApproval = value.allow && active.task.approval.tty ? { ...active.task.approval } : undefined;
    active.task.approval = undefined; active.task.status = 'running';
    if (currentRun(active.task)?.progress?.phase !== 'stopping') progress(active.task, 'tool');
    const worker = active.worker;
    persist(active.task);
    worker.postMessage({ type: 'approve', id: value.approvalId, allow: value.allow });
  });
}
async function createWindow() {
  win = new BrowserWindow({ width: 1440, height: 940, minWidth: 1080, minHeight: 720, title: 'Jalo', titleBarStyle: 'hiddenInset', backgroundColor: '#f8f9fb',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true } });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.on('will-attach-webview', event => event.preventDefault());
  win.webContents.on('render-process-gone', (_event, details) => diagnostics.record({ event: 'renderer_gone', exitCode: details.exitCode }));
  win.webContents.on('did-fail-load', (_event, code) => diagnostics.record({ event: 'renderer_load_failed', exitCode: code }));
  win.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  if (app.isPackaged) await win.loadFile(path.join(__dirname, '../renderer/index.html'));
  else {
    if (!developmentUrl || new URL(developmentUrl).hostname !== '127.0.0.1') throw new Error('请使用 npm run dev 启动开发版');
    await win.loadURL(developmentUrl);
  }
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { win?.show(); win?.focus(); });
  app.whenReady().then(async () => {
    diagnostics.record({ event: 'app_start' });
    store = await Store.open(path.join(app.getPath('userData'), 'local-code.sqlite'));
    settingsService = new SettingsService(store, safeStorage, error => diagnostics.record({ event: 'ipc_error', channel: 'settings:save', errorCategory: errorCategory(error) }));
    session = new SessionStore(path.join(app.getPath('userData'), 'ui-session.json'));
    evaluation = new EvaluationController(store, () => utilityProcess.fork(path.join(__dirname, 'worker.cjs'), [], { serviceName: 'Jalo Model Evaluation', stdio: 'ignore' }), broadcast, app.getVersion());
    tasks = [...new Map([...store.taskPage().tasks, ...store.busySummaries()].map(task => [task.id, task])).values()]; registerApi();
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: 'Jalo', submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'quit', label: '退出' }] }, { label: '编辑', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] }, { label: '窗口', submenu: [{ role: 'minimize' }, { role: 'zoom' }] }]));
    await createWindow();
    diagnostics.record({ event: 'app_ready' });
  }).catch(error => { diagnostics.record({ event: 'startup_error', errorCategory: errorCategory(error) }); dialog.showErrorBox('启动失败', error.message); app.quit(); });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => {
    if (quitting) return; quitting = true;
    if (active) recordIncompleteReply(active.task);
    updates.dispose(); replies.dispose();
    fileNameIndex.clear();
    if(store)closingProjectIds = store.projects(true).map(p=>p.id);
    try{session?.flush();}catch{diagnostics.record({event:'ipc_error',errorCategory:'permission'});}
    diagnostics.record({ event: 'app_quit' });
    evaluation?.shutdown();
    commands.shutdown();
    if (active) { clearTimeout(active.timer); killProcesses(active.pids); active.worker.kill(); }
    if (store) {
      try { for (const summary of tasks.filter(t => busyStatuses.includes(t.status))) { const task = readTask(summary.id); task.status = 'interrupted'; task.approval = undefined; task.error = '应用已退出，请检查修改后手动继续。'; sealRun(task, 'interrupted'); store.deferTask(task, task.currentRunId); } store.close(); }
      catch (error) { diagnostics.record({ event: 'ipc_error', errorCategory: errorCategory(error) }); dialog.showErrorBox('任务记录保存失败', '退出前未能保存最后的任务记录，请检查磁盘空间和数据目录权限。'); }
    }
  });
}
