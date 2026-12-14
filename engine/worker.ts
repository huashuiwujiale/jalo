import { randomUUID } from 'node:crypto';
import type { Approval, EngineEvent, Settings } from '../shared/types';
import { MessagePatchSender, type WorkerInput } from '../shared/worker-wire';
import { createProvider } from './providers';
import { ToolRegistry } from './tools';
import { validateContinuationFiles } from './continuation';
import { gitPatch } from './git-review';
import { captureReferences } from './project-files';
import { TaskRunner } from './runner';
import { SteeringInbox } from './steering';
const steering = new SteeringInbox();
import { runEvaluation } from './evaluation';
import { contextLimitMessage } from '../shared/model-context';
import { findLocalModel } from '../shared/models';
const port = (process as any).parentPort;
if (!port) throw new Error('任务引擎必须由 Electron utilityProcess 启动');
const controller = new AbortController();
let pending: { id: string; resolve: (allow: boolean) => void } | undefined;
let started = false;
let runId: string | undefined;
let messages: MessagePatchSender;
const pendingReplies = new Map<string, { resolve: (value: string) => void; reject: (error: Error) => void }>();
const checkpoints = new Map<string, { resolve: () => void; reject: (e: Error) => void }>();
const emit = (event: EngineEvent) => {
  if (event.type === 'messages') {
    const patch = messages.update(event.messages);
    if (patch) port.postMessage({ ...patch, runId });
  } else port.postMessage({ ...event, runId, ...(event.type === 'event' ? { event: { ...event.event, runId } } : {}) });
};
// 防止 cancel 先于异步校验到达时，新注册的审批或回调 Promise 永久挂起。
const approve = (approval: Approval) => controller.signal.aborted
  ? Promise.resolve(false)
  : new Promise<boolean>(resolve => {
      pending = { id: approval.id, resolve }; emit({ type: 'approval', approval });
    });
port.on('message', async ({ data }: any) => {
  if (data.type === 'command-result' || data.type === 'attachment-result') { const pending = pendingReplies.get(data.id); pendingReplies.delete(data.id); if (data.error) pending?.reject(new Error(data.error)); else pending?.resolve(data.result); return; }
  if (data.type === 'steer') { if (!controller.signal.aborted && runId && data.runId === runId) steering.add(data.followup); return; }
  if (data.type === 'checkpoint-ack') { const waiting = checkpoints.get(data.id); checkpoints.delete(data.id); if (data.error) waiting?.reject(new Error(data.error)); else waiting?.resolve(); return; }
  if (data.type === 'cancel') { controller.abort(); for (const reply of pendingReplies.values()) reply.reject(new Error('任务已停止')); pendingReplies.clear(); for (const c of checkpoints.values()) c.reject(new Error('任务已停止')); checkpoints.clear(); pending?.resolve(false); pending = undefined; return; }
  if (data.type === 'evaluate' && !started) {
    started = true;
    await runEvaluation(data.report, data.settings, data.home, controller.signal, report => port.postMessage({ type: 'evaluation-update', report }));
    return;
  }
  if (data.type === 'approve') {
    if (pending?.id === data.id) { pending.resolve(data.allow === true); pending = undefined; emit({ type: 'approval-resolved' }); }
    return;
  }
  if (data.type !== 'start' || started) return;
  started = true;
  const { input, root, backupDir, commandDirectory } = data as { input: WorkerInput; root?: string; backupDir: string; commandDirectory?: string };
  runId = input?.run?.id;
  for (const followup of input.followups || []) steering.add(followup);
  const settings: Settings = { ...data.settings };
  try {
    const run = input?.run;
    if (!run?.id) throw new Error('缺少本轮执行记录，禁止执行');
    messages = new MessagePatchSender(input.messages);
    emit({ type: 'progress', progress: { phase: 'preparing', since: Date.now() } });
    const projectRoot = input.projectId ? root : undefined;
    if (input.projectId && !projectRoot) throw new Error('项目目录不存在');
    if (projectRoot) {
      await captureReferences({ id: input.projectId, name: '', path: projectRoot }, run.references);
      if (run.gitReview) await gitPatch(projectRoot, run.gitReview.path, run.gitReview.version);
      if (run.continuationFiles) await validateContinuationFiles(projectRoot, run.continuationFiles);
    }
    const provider = createProvider(settings);
    emit({ type: 'progress', progress: { phase: 'connecting', since: Date.now() } });
    const model = provider.findModel ? await provider.findModel(input.model, controller.signal)
      : findLocalModel(await provider.list(controller.signal), input.model);
    if (!model) throw new Error('选择的模型不存在，请刷新模型列表');
    if (projectRoot && model.toolUse === false) throw new Error('模型服务标记此模型不支持工具调用，请选择其他模型');
    if (settings.thinking && settings.thinking !== 'auto' && !model.thinking) throw new Error('当前模型未报告支持切换思考，请刷新模型列表或使用默认思考模式');
    const configuredContext = settings.contextLength;
    const targetContext = Math.min(configuredContext, model.maxContext);
    settings.contextLength = targetContext;
    if (settings.maxTokens >= targetContext / 2) throw new Error(contextLimitMessage({
      configured: configuredContext, maximum: model.maxContext,
      effective: targetContext, output: settings.maxTokens, provider: settings.provider,
    }));
    const matching = model.instances.find(i => i.id === input.model && i.contextLength === targetContext)
      || model.instances.find(i => i.contextLength === targetContext);
    if (matching) {
      settings.model = matching.id;
    } else {
      emit({ type: 'progress', progress: { phase: 'loading', since: Date.now() } });
      if (model.instances.length > 0) {
        const loaded = model.instances.map(i => i.contextLength).join(' / ');
        emit({ type: 'event', event: { id: randomUUID(), at: Date.now(), kind: 'notice', text: `已加载实例上下文（${loaded}）与 Jalo 设置（${targetContext}）不一致，正在自动卸载并按 ${targetContext} 重新加载…` } });
        for (const old of model.instances) await provider.unload(old.id, controller.signal);
      }
      settings.model = await provider.load(model.key, targetContext, controller.signal);
    }
    const hasHistoricalAttachments = input.messages.some(message => message.attachment && message.attachment.runId !== run.id);
    const registry = projectRoot ? new ToolRegistry({
      managedCommand: approval => controller.signal.aborted
        ? Promise.reject(new Error('任务已停止'))
        : new Promise((resolve, reject) => { pendingReplies.set(approval.id, { resolve, reject }); emit({ type: 'managed-command', approval }); }),
      commandStatus: commandId => controller.signal.aborted
        ? Promise.reject(new Error('任务已停止'))
        : new Promise((resolve, reject) => { const id = randomUUID(); pendingReplies.set(id, { resolve, reject }); emit({ type: 'command-status', id, commandId }); }),
      readAttachment: hasHistoricalAttachments ? input => controller.signal.aborted
        ? Promise.reject(new Error('任务已停止'))
        : new Promise((resolve, reject) => {
          const id = randomUUID();
          pendingReplies.set(id, { resolve, reject });
          emit({ type: 'attachment-request', id, ...input });
        }) : undefined,
      root: projectRoot, backupDir, commandDirectory, signal: controller.signal, timeout: settings.commandTimeout, emit, approve, changes: input.changes, mode: run.mode, runId, reviewChanges: input.reviewChanges,
      checkpoint: change => controller.signal.aborted
        ? Promise.reject(new Error('任务已停止'))
        : new Promise<void>((resolve, reject) => { checkpoints.set(change.id, { resolve, reject }); emit({ type: 'checkpoint', checkpoint: change }); }),
    }) : undefined;
    await new TaskRunner(provider, registry, settings, emit, controller.signal, () => steering.take()).run({ messages: input.messages });
  } catch (error) {
    emit({ type: 'done', status: controller.signal.aborted ? 'cancelled' : 'failed', error: controller.signal.aborted ? undefined : (error as Error).message });
  }
});
