import { randomUUID } from 'node:crypto';
import { modelMessages } from '../shared/context';
import type { LocalModel, Message, ToolCall } from '../shared/types';
import { HttpModelProvider, type Completion, type ModelProvider, type ToolDefinition } from './provider';

const positive = (value: unknown): value is number => Number.isInteger(value) && Number(value) > 0;
type ModelTag = { name?: string; model?: string; size?: number; digest?: string; remote_host?: string; remote_model?: string };
type RunningModel = { name?: string; model?: string; context_length?: number };
type ModelProfile = Pick<LocalModel, 'maxContext' | 'toolUse'>;
const modelKey = (model: { name?: string; model?: string }) => model.name || model.model;
function parseToolArguments(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch { /* 非法历史参数降级为原始文本包装，避免跨模型续聊时解析崩溃。 */ }
  return { _raw: raw };
}

/** Ollama's native API keeps num_ctx explicit and returns complete tool arguments as objects. */
export class OllamaProvider extends HttpModelProvider implements ModelProvider {
  private profiles = new Map<string, { digest: string; value: Promise<ModelProfile | undefined> }>();
  protected get serviceName() { return 'Ollama'; }
  private async catalog(signal?: AbortSignal) {
    const [tags, running] = await Promise.all([
      this.request('/api/tags', undefined, signal).then(r => r.json()),
      this.request('/api/ps', undefined, signal).then(r => r.json()),
    ]);
    if (!Array.isArray(tags.models) || !Array.isArray(running.models)) throw new Error('Ollama 模型列表格式不兼容，请更新 Ollama');
    const available: ModelTag[] = tags.models.filter((m: ModelTag) => !m.remote_host && !m.remote_model && !/(?:-cloud|:cloud)$/.test(String(modelKey(m))));
    return { available, running: running.models as RunningModel[] };
  }
  private async fetchProfile(key: string, signal?: AbortSignal): Promise<ModelProfile | undefined> {
    const info = await (await this.request('/api/show', { model: key }, signal)).json();
    const capabilities = info.capabilities;
    if (info.remote_host || info.remote_model || (Array.isArray(capabilities) && !capabilities.includes('completion'))) return undefined;
    const context = Object.entries(info.model_info || {}).find(([name, value]) => /^[^.]+\.context_length$/.test(name) && positive(value))?.[1];
    return { maxContext: positive(context) ? context : 4096, toolUse: Array.isArray(capabilities) ? capabilities.includes('tools') : undefined };
  }
  private async describe(entry: ModelTag, running: RunningModel[], signal?: AbortSignal): Promise<LocalModel | undefined> {
    const key = modelKey(entry);
    if (typeof key !== 'string' || !key || key.length > 300) throw new Error('Ollama 返回了无效的模型名称');
    let profile: ModelProfile | undefined;
    if (typeof entry.digest === 'string' && entry.digest && !signal) {
      const cached = this.profiles.get(key);
      const request = cached?.digest === entry.digest ? cached : { digest: entry.digest, value: this.fetchProfile(key) };
      this.profiles.set(key, request);
      try { profile = await request.value; }
      catch (error) {
        if (this.profiles.get(key) === request) this.profiles.delete(key);
        throw error;
      }
    } else {
      profile = await this.fetchProfile(key, signal);
    }
    if (!profile) return undefined;
    return { ...profile, key, name: key, size: positive(entry.size) ? entry.size : 0,
      instances: running.filter(model => modelKey(model) === key).map(model => ({ id: key, contextLength: positive(model.context_length) ? model.context_length : 4096 })) };
  }
  async findModel(key: string, signal?: AbortSignal) {
    const { available, running } = await this.catalog(signal);
    const model = available.find(entry => modelKey(entry) === key);
    return model && this.describe(model, running, signal);
  }
  async list(signal?: AbortSignal): Promise<LocalModel[]> {
    const { available, running } = await this.catalog(signal);
    const localKeys = new Set(available.map(modelKey));
    for (const key of this.profiles.keys()) if (!localKeys.has(key)) this.profiles.delete(key);
    const models: (LocalModel | undefined)[] = new Array(available.length);
    let next = 0;
    // Bound metadata requests so opening a long catalog does not flood the server.
    await Promise.all(Array.from({ length: Math.min(4, available.length) }, async () => {
      while (next < available.length) {
        const index = next++;
        models[index] = await this.describe(available[index], running, signal);
      }
    }));
    return models.filter((m): m is LocalModel => !!m);
  }
  async load(key: string, contextLength: number, signal?: AbortSignal) {
    const result = await (await this.request('/api/generate', { model: key, stream: false, keep_alive: '5m', options: { num_ctx: contextLength } }, signal, 300000)).json();
    if (result.error || result.done !== true) throw new Error(`Ollama 模型加载失败：${String(result.error || '未返回完成标记').slice(0, 500)}`);
    const running = await (await this.request('/api/ps', undefined, signal)).json();
    const instance = running.models?.find((m: any) => (m.name || m.model) === key);
    if (!instance || !positive(instance.context_length) || instance.context_length < contextLength) throw new Error('Ollama 模型加载未达到请求的上下文长度，请检查服务版本和可用内存');
    return key;
  }
  async unload(instance: string, signal?: AbortSignal) {
    const result = await (await this.request('/api/generate', { model: instance, stream: false, keep_alive: 0 }, signal, 300000)).json();
    if (result.error || result.done !== true) throw new Error(`Ollama 模型卸载失败：${String(result.error || '未返回完成标记').slice(0, 500)}`);
  }
  async generate(messages: Message[], tools: ToolDefinition[], signal: AbortSignal, delta: (text: string) => void, forceTool?: string, activity?: () => void): Promise<Completion> {
    const names = new Map(messages.flatMap(m => (m.tool_calls || []).map(c => [c.id, c.function.name] as const)));
    const history = modelMessages(messages).map(m => ({
      role: m.role, content: m.content || '',
      ...(m.role === 'tool' ? { tool_name: names.get(m.tool_call_id!) } : {}),
      ...(m.tool_calls ? { tool_calls: m.tool_calls.map(c => ({ type: 'function', function: { name: c.function.name, arguments: parseToolArguments(c.function.arguments) } })) } : {}),
    }));
    const response = await this.request('/api/chat', {
      model: this.settings.model, messages: history,
      ...(tools.length || forceTool ? { tools: forceTool ? tools.filter(t => t.function.name === forceTool) : tools } : {}),
      stream: true, keep_alive: '5m',
      options: { num_ctx: this.settings.contextLength, num_predict: this.settings.maxTokens, temperature: this.settings.temperature },
    }, signal, 300000, true);
    let buffer = '', content = '', done = false, finishReason = '', reasoningCharacters = 0, reportedActivity = false;
    const calls: ToolCall[] = [];
    const consume = (line: string) => {
      if (!line.trim()) return;
      let chunk: any;
      try { chunk = JSON.parse(line); } catch { throw new Error('Ollama 返回了无效的流式 JSON'); }
      if (chunk.error) throw new Error(`Ollama 推理失败：${String(chunk.error).slice(0, 500)}`);
      const message = chunk.message || {};
      if (!reportedActivity && (message.content || message.thinking || message.tool_calls?.length)) { reportedActivity = true; activity?.(); }
      if (typeof message.thinking === 'string') reasoningCharacters += message.thinking.length;
      if (typeof message.content === 'string') { content += message.content; delta(message.content); }
      if (message.tool_calls !== undefined && !Array.isArray(message.tool_calls)) throw new Error('Ollama 工具调用格式无效');
      for (const part of message.tool_calls || []) {
        const fn = part.function;
        if (calls.length >= 16 || typeof fn?.name !== 'string' || !fn.name || !fn.arguments || typeof fn.arguments !== 'object' || Array.isArray(fn.arguments)) throw new Error('Ollama 工具调用名称或参数无效');
        const args = JSON.stringify(fn.arguments);
        if (args.length > 100000) throw new Error('工具参数过大');
        calls.push({ id: randomUUID(), type: 'function', function: { name: fn.name, arguments: args } });
      }
      if (chunk.done === true) {
        done = true;
        finishReason = chunk.done_reason || 'stop';
      }
    };
    await this.readStream(response, signal, text => {
      buffer += text;
      let boundary: number;
      while (!done && (boundary = buffer.indexOf('\n')) >= 0) { consume(buffer.slice(0, boundary)); buffer = buffer.slice(boundary + 1); }
      return done;
    }, () => {
      if (!done && buffer.trim()) consume(buffer);
    });
    if (!done) throw new Error('Ollama 模型响应中断，未执行本轮工具调用');
    return { message: { role: 'assistant', content: content || null, ...(calls.length ? { tool_calls: calls } : {}) }, finishReason: calls.length && finishReason === 'stop' ? 'tool_calls' : finishReason, reasoningCharacters };
  }
}
