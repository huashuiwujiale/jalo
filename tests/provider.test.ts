import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HttpModelProvider, LMStudioProvider } from '../engine/provider';
import { defaults } from '../shared/types';
import { settingsSchema } from '../shared/validation';
const frame = (delta: unknown, finish_reason: string | null = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`;
function fakeStream(text: string, split = 7) {
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream({ start(controller) { for (let i = 0; i < bytes.length; i += split) controller.enqueue(bytes.slice(i, i + split)); controller.close(); } }));
}
test('LM Studio chat choices override the global default for both probing and generation', async () => {
  const { lmStudioReasoning: _, ...legacy } = defaults;
  assert.equal(settingsSchema.parse(legacy).lmStudioReasoning, 'auto');
  assert.equal(settingsSchema.safeParse({ ...defaults, lmStudioReasoning: 'invalid' }).success, false);
  for (const mode of [undefined, 'auto', 'off', 'on'] as const) {
    const sent: any[] = [];
    const p = new LMStudioProvider({ ...defaults, lmStudioReasoning: 'off', thinking: mode }, (async (_url, options) => {
      sent.push(JSON.parse(String(options?.body))); return fakeStream(frame({ content: 'OK' }, 'stop'));
    }) as typeof fetch);
    for (const force of [undefined, 'capability_check']) await p.generate([], [], new AbortController().signal, () => {}, force);
    assert.ok(sent.every(body => body.reasoning_effort === (mode === 'on' ? 'low' : 'none')));
  }
});
test('stream parser preserves fragmented UTF-8 text and tool arguments', async () => {
  let sent: any;
  const stream = frame({ content: '你好' }) + frame({ tool_calls: [{ index: 0, id: 'call-a', function: { name: 'read_file', arguments: '{"pa' } }] }) + frame({ tool_calls: [{ index: 0, function: { arguments: 'th":"a.ts"}' } }] }) + frame({}, 'tool_calls') + 'data: [DONE]\n\n';
  const provider = new LMStudioProvider({ ...defaults, model: 'local' }, (async (_url, options) => { sent = JSON.parse(String(options?.body)); return fakeStream(stream); }) as typeof fetch);
  let text = ''; const result = await provider.generate([], [], new AbortController().signal, d => text += d);
  assert.equal(text, '你好'); assert.equal(result.message.tool_calls?.[0].function.arguments, '{"path":"a.ts"}'); assert.equal(sent.stream, true);
  assert.equal('tools' in sent, false); assert.equal('tool_choice' in sent, false);
});
test('truncated streams cannot turn into executable tools', async () => {
  const p = new LMStudioProvider(defaults, (async () => fakeStream(frame({ tool_calls: [{ index: 0, id: 'x', function: { name: 'run_command', arguments: '{}' } }] }))) as typeof fetch);
  await assert.rejects(p.generate([], [], new AbortController().signal, () => {}), /中断/);
});
test('reasoning-only streams are diagnosed without exposing reasoning as text or tool calls', async () => {
  const stream = frame({ reasoning_content: '考虑调用工具' }) + frame({ reasoning: '更多思考' }) + frame({ content: '\n' }) + frame({}, 'stop') + 'data: [DONE]\n\n';
  const p = new LMStudioProvider(defaults, (async () => fakeStream(stream, 1)) as typeof fetch);
  let visible = '';
  const result = await p.generate([], [], new AbortController().signal, d => visible += d);
  assert.equal(result.reasoningCharacters, '考虑调用工具更多思考'.length);
  assert.equal(visible, '\n'); assert.equal(result.message.content, '\n');
  assert.equal(result.message.tool_calls, undefined); assert.equal(result.finishReason, 'stop');
});
test('capability probe uses the LM Studio compatible required tool choice', async () => {
  let choice: unknown;
  const p = new LMStudioProvider(defaults, (async (_url, options) => { choice = JSON.parse(String(options?.body)).tool_choice; return fakeStream(frame({}, 'stop')); }) as typeof fetch);
  await p.generate([], [], new AbortController().signal, () => {}, 'capability_check');
  assert.equal(choice, 'required');
});
test('generation activity includes reasoning and tool arguments, but not empty keepalive frames', async () => {
  for (const delta of [{ reasoning_content: '思考' }, { tool_calls: [{ index: 0, id: 'a', function: { name: 'read_file', arguments: '{}' } }] }, { content: '回复' }]) {
    let activity = 0;
    const p = new LMStudioProvider(defaults, (async () => fakeStream(frame({}) + frame(delta) + frame({ content: '结束' }, 'stop'))) as typeof fetch);
    await p.generate([], [], new AbortController().signal, () => {}, undefined, () => activity++);
    assert.equal(activity, 1);
  }
  let activity = 0;
  const p = new LMStudioProvider(defaults, (async () => fakeStream(frame({}, 'stop'))) as typeof fetch);
  await p.generate([], [], new AbortController().signal, () => {}, undefined, () => activity++);
  assert.equal(activity, 0);
});
test('stream-body timeouts and cancellation report an actionable failure instead of raw abort errors', async () => {
  const signal = new AbortController();
  const p = new LMStudioProvider(defaults, (async () => new Response(new ReadableStream({ start(c) { c.error(new DOMException('raw timeout', 'TimeoutError')); } }))) as typeof fetch);
  await assert.rejects(p.generate([], [], signal.signal, () => {}), /响应流超时或中断/);
  signal.abort();
  await assert.rejects(p.generate([], [], signal.signal, () => {}), /任务已停止/);
});
test('v1 model management uses instance IDs and filters embedding models', async () => {
  const requests: { url: string; body?: any }[] = [];
  const p = new LMStudioProvider(defaults, (async (url, options) => {
    requests.push({ url: String(url), body: options?.body && JSON.parse(String(options.body)) });
    if (String(url).endsWith('/models/load')) return Response.json({ instance_id: 'instance-a' });
    if (String(url).endsWith('/models/unload')) return Response.json({ instance_id: 'instance-a' });
    return Response.json({ models: [{ key: 'model-a', type: 'llm', loaded_instances: [{ id: 'instance-a', config: { context_length: 8192 } }] }, { key: 'embedding', type: 'embedding' }] });
  }) as typeof fetch);
  assert.equal((await p.list()).length, 1); assert.equal(await p.load('model-a', 8192), 'instance-a'); await p.unload('instance-a');
  assert.deepEqual(requests[1].body, { model: 'model-a', context_length: 8192, echo_load_config: true });
  assert.deepEqual(requests[2].body, { instance_id: 'instance-a' });
  const mismatch = new LMStudioProvider(defaults, (async () => Response.json({ instance_id: 'instance-a', load_config: { context_length: 4096 } })) as typeof fetch);
  await assert.rejects(mismatch.load('model-a', 16384), /实际加载上下文.*4096.*16384/);
});
test('connection, auth and loading errors are actionable', async () => {
  const offline = new LMStudioProvider(defaults, (async () => { throw new TypeError('fetch failed'); }) as typeof fetch);
  await assert.rejects(offline.list(), /启动本地服务器/);
  const auth = new LMStudioProvider({ ...defaults, token: 'secret-token' }, (async () => new Response('secret-token', { status: 401 })) as typeof fetch);
  await assert.rejects(auth.list(), error => { assert.match((error as Error).message, /访问令牌/); assert.doesNotMatch((error as Error).message, /secret-token/); return true; });
  const split = new LMStudioProvider({ ...defaults, token: 'test-credential' }, async () => new Response('x'.repeat(1496) + 'test-credential', { status: 401 }));
  await assert.rejects(split.list(), error => { assert.doesNotMatch((error as Error).message, /test/); return true; });
  const load = new LMStudioProvider(defaults, (async () => new Response('out of memory', { status: 500 })) as typeof fetch);
  await assert.rejects(load.load('m', 4096), /out of memory/);
});

class TestHttpProvider extends HttpModelProvider {
  errorResponse(signal?: AbortSignal, stream = false) {
    return this.request('/error', undefined, signal, 30, stream);
  }
}

test('HTTP errors keep their status when the body stalls, exceeds the byte limit or is cancelled', async () => {
  for (const stream of [false, true]) {
    let cancelled = false;
    const provider = new TestHttpProvider(defaults, async () => new Response(new ReadableStream({
      cancel() { cancelled = true; },
    }), { status: 500 }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        provider.errorResponse(undefined, stream).then(() => 'unexpected success', error => error.message),
        new Promise<string>(resolve => { timer = setTimeout(() => resolve('body still pending'), 500); }),
      ]);
      assert.match(outcome, /HTTP 500.*超时/);
      assert.equal(cancelled, true);
    } finally { clearTimeout(timer); }
  }

  let oversizedCancelled = false;
  const oversized = new TestHttpProvider(defaults, async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(9000).fill(65)); },
    cancel() { oversizedCancelled = true; },
  }), { status: 500 }));
  await assert.rejects(oversized.errorResponse(), error => {
    assert.match((error as Error).message, /HTTP 500.*超过/);
    assert.doesNotMatch((error as Error).message, /AAAA/);
    return true;
  });
  assert.equal(oversizedCancelled, true);

  const controller = new AbortController();
  let responseReady!: () => void;
  const received = new Promise<void>(resolve => { responseReady = resolve; });
  const waiting = new TestHttpProvider(defaults, async () => {
    responseReady();
    return new Response(new ReadableStream(), { status: 500 });
  });
  const abortable = waiting.errorResponse(controller.signal);
  await received;
  controller.abort();
  await assert.rejects(abortable, /任务已停止/);
});

test('only explicitly switchable reasoning models expose a composer toggle capability', async () => {
  const values=[undefined,{allowed_options:['on'],default:'on'},{allowed_options:['off','on'],default:'off'},{allowed_options:['low','medium','high'],default:'medium'}];
  const p=new LMStudioProvider(defaults,(async()=>Response.json({models:values.map((reasoning,i)=>({key:String(i),type:'llm',capabilities:{reasoning}}))})) as typeof fetch);
  const models=await p.list();
  assert.deepEqual(models.map(m=>m.thinking),[undefined,undefined,{default:false},undefined]);
});

test('automatic thinking does not add a request override unless the global default disables it', async () => {
  for(const thinking of [undefined,'auto'] as const){
    let body:any;
    const p=new LMStudioProvider({...defaults,thinking},(async(_url,options)=>{body=JSON.parse(String(options?.body));return fakeStream(frame({content:'OK'},'stop'));}) as typeof fetch);
    await p.generate([],[],new AbortController().signal,()=>{});
    assert.equal(Object.hasOwn(body,'reasoning_effort'),false);
  }
});

test('stream idle timeout aborts stalled streams while active chunking resets the timer', async () => {
  const active = new LMStudioProvider(defaults, (async () => new Response(new ReadableStream({
    async start(controller) {
      for (const part of [frame({ content: 'a' }), frame({ content: 'b' }), frame({}, 'stop'), 'data: [DONE]\n\n']) {
        await new Promise(r => setTimeout(r, 25));
        controller.enqueue(new TextEncoder().encode(part));
      }
      controller.close();
    },
  }))) as typeof fetch, 60);
  let out = '';
  await active.generate([], [], new AbortController().signal, d => out += d);
  assert.equal(out, 'ab');

  const stalled = new LMStudioProvider(defaults, (async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(frame({ content: 'half' }))); }
  }))) as typeof fetch, 40);
  await assert.rejects(stalled.generate([], [], new AbortController().signal, () => {}), /响应流超时/);
});
