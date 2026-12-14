import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { defaults, type Message, type Task, type Settings } from '../shared/types';
import { workerInput, MessagePatchReceiver, type WorkerEvent } from '../shared/worker-wire';
import { version } from '../engine/syntax';
const require = createRequire(import.meta.url);
const call = (id: string, name: string, args: unknown) => ({ id, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } });

test('worker resolves the chosen model at send time, loads only when needed and never silently falls back', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'jalo-model-worker-'));
  const Module = require('node:module'), originalLoad = Module._load, originalPort = (process as any).parentPort;
  try {
    for (const scenario of ['loaded', 'unloaded', 'removed', 'incompatible', 'small-context', 'large-context', 'configured-context', 'model-context', 'chat', 'chat-tool'] as const) {
      const port = new EventEmitter() as any, loads: Array<{ key: string; contextLength: number }> = [], unloads: string[] = [], notices: string[] = [], generated: string[] = [];
      const chat = scenario === 'chat' || scenario === 'chat-tool';
      let result: any;
      class Provider {
        constructor(private settings: Settings) {}
        async list() { return scenario === 'removed' ? [] : [{ key:'chosen', toolUse:!chat && scenario !== 'incompatible', maxContext:scenario === 'model-context' ? 4096 : scenario === 'large-context' ? 65536 : 16384, instances:scenario === 'unloaded' ? [] : [{id:'chosen-instance',contextLength:scenario === 'small-context' ? 4096 : scenario === 'large-context' ? 32768 : 16384}] }]; }
        async load(key: string, contextLength: number) { loads.push({ key, contextLength }); return 'chosen-instance'; }
        async unload(id: string) { unloads.push(id); }
        async generate(_messages: Message[], _tools: unknown, _signal: AbortSignal, _delta: unknown, forceTool?: string) {
          generated.push(this.settings.model);
          if (chat) {
            assert.equal(forceTool, undefined);
            assert.deepEqual(_tools, []);
            assert.match(_messages[0].content!, /无项目对话/);
            if (scenario === 'chat-tool') return { message:{role:'assistant',content:null,tool_calls:[call('edit','write_file',{path:'a.txt',content:'unsafe'})]}, finishReason:'tool_calls' };
          }
          return forceTool ? { message:{role:'assistant',content:null,tool_calls:[call('probe','capability_check',{ok:true})]}, finishReason:'tool_calls' }
            : { message:{role:'assistant',content:'保留历史，按新模型给出计划。'}, finishReason:'stop' };
        }
      }
      let resolveDone: () => void;
      const done = new Promise<void>(resolve => { resolveDone = resolve; });
      port.postMessage = (event: any) => {
        if (event.type === 'event' && event.event?.kind === 'notice') notices.push(event.event.text);
        if (event.type === 'done') { result = event; resolveDone(); }
      };
      Module._load = function(id: string, ...args: any[]) { return id === './providers' ? { createProvider:(settings: Settings) => new Provider(settings) } : originalLoad.call(this,id,...args); };
      (process as any).parentPort=port;
      delete require.cache[require.resolve('../engine/worker.ts')]; require('../engine/worker.ts');
      const timer=setTimeout(()=>resolveDone(),5000);
      try {
        port.emit('message',{data:{type:'start',root:chat ? undefined : home,backupDir:path.join(home,'backups'),settings:{...defaults,model:'chosen',contextLength:scenario === 'configured-context' ? 4096 : defaults.contextLength},input:{projectId:chat ? '' : 'p',model:'chosen',messages:[{role:'user',content:'继续上一轮对话'}],changes:[],run:{id:'r',mode:chat ? 'execute' : 'plan',references:[]}}}});
        await done; assert.ok(result,`worker timed out: ${scenario}`);
        const expectsReload = scenario === 'small-context' || scenario === 'large-context';
        assert.deepEqual(unloads, expectsReload ? ['chosen-instance'] : []);
        assert.deepEqual(loads, scenario === 'unloaded' || expectsReload ? [{ key: 'chosen', contextLength: 16384 }] : []);
        if (expectsReload) {
          const expectedOld = scenario === 'small-context' ? '4096' : '32768';
          assert.ok(notices.some(n => n.includes(expectedOld) && n.includes('16384')), notices.join(';'));
        }
        if (chat) {
          assert.deepEqual(generated, ['chosen-instance']);
          assert.equal(result.status, scenario === 'chat' ? 'completed' : 'failed');
          if (scenario === 'chat-tool') assert.match(result.error, /无项目对话不支持工具调用/);
          assert.deepEqual(await fs.readdir(home), []);
        } else if(scenario === 'removed' || scenario === 'incompatible' || scenario === 'configured-context' || scenario === 'model-context') {
          assert.equal(result.status,'failed'); assert.deepEqual(generated,[]);
          if (scenario === 'configured-context') {
            assert.match(result.error, /Jalo 设置 4096/); assert.match(result.error, /提高上下文长度/); assert.doesNotMatch(result.error, /卸载/);
          } else if (scenario === 'model-context') {
            assert.match(result.error, /模型上限 4096/); assert.match(result.error, /选择支持更大上下文的模型/);
          } else assert.match(result.error,scenario === 'removed' ? /不存在/ : /工具调用/);
        } else { assert.equal(result.status,'completed'); assert.deepEqual(generated,['chosen-instance','chosen-instance']); }
      } finally { clearTimeout(timer); port.removeAllListeners(); }
    }
  } finally {
    Module._load=originalLoad; (process as any).parentPort=originalPort; delete require.cache[require.resolve('../engine/worker.ts')];
    await fs.rm(home,{recursive:true,force:true});
  }
});

test('worker sends incremental complete groups, waits for checkpoints and retains individual command approval', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'jalo-worker-test-'));
  const port = new EventEmitter() as any, outputs: WorkerEvent[] = [], requests: Message[][] = [];
  const task: Task = { id: 't', projectId: 'p', title: 'fixture', model: 'mock', status: 'running', createdAt: 1, currentRunId: 'r',
    messages: [{ role: 'user', content: '修改 a.txt' }], events: [], changes: [{ path: 'a.txt', before: 'original', after: 'old', patch: '-original\n+old' }],
    runs: [{ id: 'r', taskId: 't', mode: 'execute', input: '修改 a.txt', createdAt: 1, status: 'running', references: [
      { projectId: 'p', path: 'a.txt', startLine: 1, endLine: 1, version: version('old'), content: 'old' },
    ], changes: [], checks: [] }] };
  const payload = workerInput(task), receiver = new MessagePatchReceiver(payload.archiveLength);
  const responses = [
    { message: { role: 'assistant', content: null, tool_calls: [call('probe', 'capability_check', { ok: true })] }, finishReason: 'tool_calls' },
    { message: { role: 'assistant', content: null, tool_calls: [call('read', 'read_file', { path: 'a.txt' }), call('write', 'write_file', { path: 'a.txt', content: 'new' }), call('command', 'run_command', { command: 'printf should-not-run' })] }, finishReason: 'tool_calls' },
    { message: { role: 'assistant', content: '文件已修改，命令被拒绝。' }, finishReason: 'stop' },
  ];
  class Provider {
    async list() { return [{ key: 'mock', toolUse: true, maxContext: 16384, instances: [{ id: 'mock', contextLength: 16384 }] }]; }
    async generate(messages: Message[]) { requests.push(structuredClone(messages)); return responses.shift(); }
  }
  const Module = require('node:module'), originalLoad = Module._load, originalPort = (process as any).parentPort;
  let resolveDone: (event: any) => void, rejectDone: (error: unknown) => void;
  const done = new Promise<any>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  const timer = setTimeout(() => rejectDone(new Error('worker timeout')), 5000);
  let checkpoints = 0, approvals = 0;
  port.postMessage = (raw: WorkerEvent) => {
    try {
      const event = structuredClone(raw); outputs.push(event); assert.equal(event.runId, 'r');
      if (event.type === 'message-patch') receiver.apply(task, event);
      if (event.type === 'checkpoint') {
        checkpoints++;
        assert.equal(task.messages.some(m => m.tool_calls?.some(c => c.id === 'write')), false, 'unfinished calls cannot enter resumable context');
        assert.equal(event.checkpoint.before, 'old');
        queueMicrotask(() => port.emit('message', { data: { type: 'checkpoint-ack', id: event.checkpoint.id } }));
      }
      if (event.type === 'approval') {
        approvals++;
        queueMicrotask(() => {
          port.emit('message', { data: { type: 'approve', id: 'wrong', allow: true } });
          port.emit('message', { data: { type: 'approve', id: event.approval.id, allow: false } });
        });
      }
      if (event.type === 'done') resolveDone(event);
    } catch (error) { rejectDone(error); }
  };
  Module._load = function(id: string, ...args: any[]) { if (id === './providers') return { createProvider:() => new Provider() }; return originalLoad.call(this, id, ...args); };
  (process as any).parentPort = port;
  try {
    await fs.writeFile(path.join(home, 'a.txt'), 'old');
    require('../engine/worker.ts');
    port.emit('message', { data: { type: 'start', input: payload.input, root: home, backupDir: path.join(home, 'backups'), settings: { ...defaults, model: 'mock' } } });
    const result = await done;
    assert.equal(result.status, 'completed'); assert.equal(checkpoints, 1); assert.equal(approvals, 1);
    assert.equal(await fs.readFile(path.join(home, 'a.txt'), 'utf8'), 'new');
    const change = outputs.find(e => e.type === 'change'); assert.ok(change?.type === 'change'); assert.equal(change.change.before, 'original');
    assert.ok(task.messages.some(m => m.role === 'tool' && m.content?.includes('用户拒绝了该命令')));
    assert.deepEqual(task.messages, [...requests.at(-1)!, { role: 'assistant', content: '文件已修改，命令被拒绝。' }]);
    const patches = outputs.filter(e => e.type === 'message-patch'); assert.equal(patches.length, 3);
    assert.equal(patches[0].messages.length, 1); assert.equal(patches[1].messages.length, 4); assert.equal(patches[2].messages.length, 1);
    assert.ok(!outputs.some(e => e.type === 'process'), 'denied command must never spawn');
  } finally {
    clearTimeout(timer); Module._load = originalLoad; (process as any).parentPort = originalPort;
    port.removeAllListeners(); delete require.cache[require.resolve('../engine/worker.ts')];
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('worker bridges approved PTY launches and command status replies without spawning locally', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'jalo-managed-worker-'));
  const Module = require('node:module'), originalLoad = Module._load, originalPort = (process as any).parentPort;
  const port = new EventEmitter() as any, events: any[] = [];
  const commandId = 'cb5091bf-a040-44df-9192-99579ebc3b15';
  const replies = [
    { message: { role: 'assistant', content: null, tool_calls: [call('probe', 'capability_check', { ok: true })] }, finishReason: 'tool_calls' },
    { message: { role: 'assistant', content: null, tool_calls: [call('start', 'run_command', { command: 'fixture-only', background: true })] }, finishReason: 'tool_calls' },
    { message: { role: 'assistant', content: null, tool_calls: [call('status', 'command_status', { commandId })] }, finishReason: 'tool_calls' },
    { message: { role: 'assistant', content: '后台命令仍在运行。' }, finishReason: 'stop' },
  ];
  class Provider {
    async list() { return [{ key: 'mock', toolUse: true, maxContext: 16384, instances: [{ id: 'mock', contextLength: 16384 }] }]; }
    async generate() { return replies.shift(); }
  }
  let finish: (value: any) => void;
  const done = new Promise<any>(resolve => { finish = resolve; }), timeout = setTimeout(() => finish(undefined), 5000);
  port.postMessage = (event: any) => {
    events.push(event);
    if (event.type === 'approval') queueMicrotask(() => port.emit('message', { data: { type: 'approve', id: event.approval.id, allow: true } }));
    if (event.type === 'managed-command' || event.type === 'command-status') queueMicrotask(() => port.emit('message', { data: { type: 'command-result', id: event.approval?.id || event.id, result: event.type === 'managed-command' ? `后台启动 ${commandId}` : 'running' } }));
    if (event.type === 'done') finish(event);
  };
  Module._load = function(id: string, ...args: any[]) {
    if (id === './providers') return { createProvider: () => new Provider() };
    if (id === './provider') return { ...originalLoad.call(this, id, ...args), LMStudioProvider: Provider };
    return originalLoad.call(this, id, ...args);
  };
  (process as any).parentPort = port;
  try {
    require('../engine/worker.ts');
    port.emit('message', { data: { type: 'start', root: home, backupDir: path.join(home, 'backup'), settings: { ...defaults, model: 'mock' }, input: { projectId: 'p', model: 'mock', messages: [{ role: 'user', content: '启动后台命令并核对状态' }], changes: [], run: { id: 'r', mode: 'execute', references: [] } } } });
    const result = await done; assert.equal(result?.status, 'completed');
    assert.equal(events.filter(e => e.type === 'approval').length, 1);
    assert.equal(events.filter(e => e.type === 'managed-command').length, 1);
    assert.equal(events.filter(e => e.type === 'command-status').length, 1);
    assert.ok(!events.some(e => e.type === 'process'));
  } finally {
    clearTimeout(timeout); Module._load = originalLoad; (process as any).parentPort = originalPort;
    port.removeAllListeners(); delete require.cache[require.resolve('../engine/worker.ts')];
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('worker resolves attachment replies and rejects new requests after cancel arrives', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'jalo-cancel-worker-'));
  const Module = require('node:module'), originalLoad = Module._load, originalPort = (process as any).parentPort;
  const port = new EventEmitter() as any, events: any[] = [];
  let finish: (value: any) => void;
  const done = new Promise<any>(resolve => { finish = resolve; }), timeout = setTimeout(() => finish(undefined), 5000);
  class Provider {
    async list() { return [{ key: 'mock', toolUse: true, maxContext: 16384, instances: [{ id: 'mock', contextLength: 16384 }] }]; }
    async generate(_messages: Message[], _tools: unknown, _signal: AbortSignal, _delta: unknown, forceTool?: string) {
      return forceTool
        ? { message: { role: 'assistant', content: null, tool_calls: [call('probe', 'capability_check', { ok: true })] }, finishReason: 'tool_calls' }
        : { message: { role: 'assistant', content: 'done' }, finishReason: 'stop' };
    }
  }
  let capturedOptions: any;
  port.postMessage = (event: any) => { events.push(event); if (event.type === 'done') finish(event); };
  Module._load = function(id: string, ...args: any[]) {
    if (id === './providers') return { createProvider: () => new Provider() };
    if (id === './tools') {
      const mod = originalLoad.call(this, id, ...args);
      const OriginalToolRegistry = mod.ToolRegistry;
      return { ...mod, ToolRegistry: class extends OriginalToolRegistry { constructor(options: any) { super(options); capturedOptions = options; } } };
    }
    return originalLoad.call(this, id, ...args);
  };
  (process as any).parentPort = port;
  try {
    require('../engine/worker.ts');
    const sourceRunId = randomUUID();
    const historical = { role: 'user', content: 'earlier request', attachment: { runId: sourceRunId, summary: 'a.txt' } };
    port.emit('message', { data: { type: 'start', root: home, backupDir: path.join(home, 'backup'), settings: { ...defaults, model: 'mock' }, input: { projectId: 'p', model: 'mock', messages: [historical, { role: 'user', content: 'test' }], changes: [], run: { id: 'r', mode: 'execute', references: [] } } } });
    const result = await done;
    assert.equal(result?.status, 'completed');
    const attachment = { sourceRunId, file: 'a.txt', offset: 0 };
    const read = capturedOptions.readAttachment(attachment);
    const request = events.at(-1);
    assert.deepEqual(request, { type: 'attachment-request', id: request.id, ...attachment, runId: 'r' });
    port.emit('message', { data: { type: 'attachment-result', id: request.id, result: 'saved snapshot' } });
    assert.equal(await read, 'saved snapshot');
    const pendingRead = assert.rejects(capturedOptions.readAttachment(attachment), /任务已停止/);
    // 取消到达后，再触发审批/检查点/托管命令回调均应立即结束而不挂起
    port.emit('message', { data: { type: 'cancel' } });
    await pendingRead;
    const beforeCount = events.length;
    assert.equal(await capturedOptions.approve({ id: 'a1', command: 'echo 1', cwd: home, timeout: 10 }), false);
    await assert.rejects(capturedOptions.checkpoint({ id: 'c1', runId: 'r', path: 'a.txt', before: null, after: 'x', beforeVersion: null, afterVersion: 'v', patch: '', check: { status: 'skipped' }, state: 'prepared' }), /任务已停止/);
    await assert.rejects(capturedOptions.managedCommand({ id: 'm1', command: 'echo 1', cwd: home, timeout: 10, tty: true }), /任务已停止/);
    await assert.rejects(capturedOptions.commandStatus('cb5091bf-a040-44df-9192-99579ebc3b15'), /任务已停止/);
    await assert.rejects(capturedOptions.readAttachment(attachment), /任务已停止/);
    assert.equal(events.length, beforeCount);
  } finally {
    clearTimeout(timeout); Module._load = originalLoad; (process as any).parentPort = originalPort;
    port.removeAllListeners(); delete require.cache[require.resolve('../engine/worker.ts')];
    await fs.rm(home, { recursive: true, force: true });
  }
});
