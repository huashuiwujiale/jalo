import type { LocalModel, Message, Settings, ToolCall } from '../shared/types';
import { modelMessages } from '../shared/context';
export interface ToolDefinition { type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }
export interface Completion { message: Message; finishReason: string; reasoningCharacters?: number }
export interface ModelProvider {
  list(signal?: AbortSignal): Promise<LocalModel[]>;
  findModel?(key: string, signal?: AbortSignal): Promise<LocalModel | undefined>;
  load(key: string, contextLength: number, signal?: AbortSignal): Promise<string>;
  unload(instance: string, signal?: AbortSignal): Promise<void>;
  generate(messages: Message[], tools: ToolDefinition[], signal: AbortSignal, delta: (text: string) => void, forceTool?: string, activity?: () => void): Promise<Completion>;
}
export class HttpModelProvider {
  constructor(public settings: Settings, private fetcher: typeof fetch = fetch, protected streamIdleTimeout = 120000) {}
  protected get serviceName() { return 'LM Studio'; }
  protected async request(path: string, body?: unknown, signal?: AbortSignal, timeout = 30000, stream = false) {
    const headerAbort = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      headerAbort.abort(new DOMException('timeout', 'TimeoutError'));
    }, timeout);
    timer.unref?.();
    const combined = signal ? AbortSignal.any([signal, headerAbort.signal]) : headerAbort.signal;
    try {
      const response = await this.fetcher(`${this.settings.baseUrl.replace(/\/$/, '')}${path}`, {
        method: body === undefined ? 'GET' : 'POST', signal: combined, redirect: 'error',
        headers: { 'Content-Type': 'application/json', ...(this.settings.token ? { Authorization: `Bearer ${this.settings.token}` } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response.ok) {
        clearTimeout(timer);
        const detail = await this.readErrorDetail(response, Math.min(timeout, 5000), signal);
        const hint = response.status === 401 ? '访问令牌不正确。' : response.status === 404 ? (this.serviceName === 'LM Studio' ? '请使用提供 /api/v1/models 的 LM Studio 版本。' : '请检查 Ollama 服务地址、模型名称及版本。') : '';
        throw new Error(`${this.serviceName} HTTP ${response.status}：${hint}${detail}`);
      }
      // 流式请求在收到响应头后释放首字节定时器，后续交由 readStream 按 chunk 空闲超时保护长推理。
      if (stream) clearTimeout(timer);
      return response;
    } catch (error) {
      clearTimeout(timer);
      if (signal?.aborted) throw new Error('任务已停止');
      if (timedOut) throw new Error(`${this.serviceName} 请求超时，请检查模型或降低上下文长度`);
      if (error instanceof TypeError) throw new Error(`无法连接 ${this.serviceName}，请启动本地服务器并检查服务地址`);
      throw error;
    }
  }
  private async readErrorDetail(response: Response, timeout: number, signal?: AbortSignal) {
    if (!response.body) return '';
    const deadline = AbortSignal.timeout(timeout);
    const bodySignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let detail = '', bytes = 0;
    try {
      for (;;) {
        const chunk = await this.readNextChunk(reader, bodySignal);
        if (chunk.done) {
          detail += decoder.decode();
          // 完整脱敏后再截取显示内容，避免令牌恰好跨过显示上限。
          if (this.settings.token) detail = detail.split(this.settings.token).join('[令牌已隐藏]');
          return detail.slice(0, 1500);
        }
        bytes += chunk.value.byteLength;
        if (bytes > 8192) return '错误正文超过大小限制。';
        detail += decoder.decode(chunk.value, { stream: true });
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      if (deadline.aborted || (error instanceof Error && error.name === 'TimeoutError')) return '读取错误正文超时。';
      return '错误正文读取中断。';
    } finally {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  private readNextChunk(reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal) {
    return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
      const timer = setTimeout(() => {
        const err = new DOMException('stream idle timeout', 'TimeoutError');
        void reader.cancel(err).catch(() => {});
        reject(err);
      }, this.streamIdleTimeout);
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal.reason instanceof Error ? signal.reason : new Error('任务已停止'));
      };
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
      reader.read().then(
        result => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); resolve(result); },
        error => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); reject(error); },
      );
    });
  }
  // 公共流式读取器：统一 2 MB 上限、每 chunk 重置空闲超时、UTF-8 流解码与异常归类。
  protected async readStream(response: Response, signal: AbortSignal, onText: (text: string) => boolean, onEnd?: () => void) {
    if (!response.body) throw new Error('模型没有返回响应流');
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let received = 0, done = false;
    try {
      while (!done) {
        signal.throwIfAborted();
        const chunk = await this.readNextChunk(reader, signal);
        if (chunk.done) {
          const tail = decoder.decode();
          if (tail) done = onText(tail);
          break;
        }
        received += chunk.value.length;
        if (received > 2_000_000) throw new Error('模型响应超过大小限制');
        const text = decoder.decode(chunk.value, { stream: true });
        if (text) done = onText(text);
      }
      if (!done) onEnd?.();
    } catch (error) {
      if (signal.aborted) throw new Error('任务已停止');
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new Error(`${this.serviceName} 响应流超时或中断，本轮未完成的工具调用没有执行。请检查服务状态后继续。`);
      }
      if (error instanceof TypeError) {
        throw new Error(`${this.serviceName} 响应流连接中断，本轮未完成的工具调用没有执行。请检查服务状态后继续。`);
      }
      throw error;
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
}
export class LMStudioProvider extends HttpModelProvider implements ModelProvider {
  async list(signal?: AbortSignal): Promise<LocalModel[]> {
    const data = await (await this.request('/api/v1/models', undefined, signal)).json();
    if (!Array.isArray(data.models)) throw new Error('模型列表格式不兼容，需要 LM Studio v1 REST API');
    return data.models.filter((m: any) => m.type === 'llm').map((m: any) => ({
      key: m.key, name: m.display_name || m.key, size: m.size_bytes || 0,
      maxContext: m.max_context_length || 4096, toolUse: m.capabilities?.trained_for_tool_use,
      ...(m.capabilities?.reasoning?.allowed_options?.includes('on') && m.capabilities.reasoning.allowed_options.includes('off') ? { thinking: { default: m.capabilities.reasoning.default === 'on' } } : {}),
      instances: (m.loaded_instances || []).map((i: any) => ({ id: i.id, contextLength: i.config?.context_length || 4096 })),
    }));
  }
  async load(key: string, contextLength: number, signal?: AbortSignal) {
    const result = await (await this.request('/api/v1/models/load', { model: key, context_length: contextLength, echo_load_config: true }, signal, 300000)).json();
    if (typeof result.instance_id !== 'string') throw new Error('模型加载未返回有效实例 ID');
    if (typeof result.load_config?.context_length === 'number' && result.load_config.context_length < contextLength) {
      throw new Error(`LM Studio 实际加载上下文（${result.load_config.context_length}）小于请求的 ${contextLength}，请检查 LM Studio 设置和可用内存`);
    }
    return result.instance_id;
  }
  async unload(instance: string, signal?: AbortSignal) { await this.request('/api/v1/models/unload', { instance_id: instance }, signal); }
  async generate(messages: Message[], tools: ToolDefinition[], signal: AbortSignal, delta: (text: string) => void, forceTool?: string, activity?: () => void): Promise<Completion> {
    const thinking = this.settings.thinking && this.settings.thinking !== 'auto' ? this.settings.thinking : this.settings.lmStudioReasoning;
    const response = await this.request('/v1/chat/completions', {
      model: this.settings.model, messages: modelMessages(messages), stream: true,
      temperature: this.settings.temperature, max_tokens: this.settings.maxTokens,
      ...(thinking === 'off' ? { reasoning_effort: 'none' } : thinking === 'on' ? { reasoning_effort: 'low' } : {}),
      // LM Studio 接受字符串类型的 tool_choice；能力探测只暴露单个工具。
      ...(tools.length || forceTool ? { tools, tool_choice: forceTool ? 'required' : 'auto', parallel_tool_calls: false } : {}),
    }, signal, 300000, true);
    let buffer = '', content = '', finishReason = '', doneMarker = false;
    let reasoningCharacters = 0;
    let reportedActivity = false;
    const calls = new Map<number, ToolCall>();
    const consume = (event: string) => {
      const payload = event.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
      if (!payload) return;
      if (payload === '[DONE]') { doneMarker = true; return; }
      let json: any;
      try { json = JSON.parse(payload); } catch { throw new Error('模型返回了无效的流式 JSON'); }
      if (json.error) throw new Error(`模型推理失败：${String(json.error.message || json.error).slice(0, 500)}`);
      const choice = json.choices?.[0];
      if (!choice) return;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const d = choice.delta || {};
      if (!reportedActivity && (d.content || d.reasoning_content || d.reasoning || d.tool_calls?.length)) { reportedActivity = true; activity?.(); }
      // 仅统计思考字符数用于空回复诊断，绝不把思考内容当作可执行输出。
      const reasoning = d.reasoning_content ?? d.reasoning;
      if (typeof reasoning === 'string') reasoningCharacters += reasoning.length;
      if (typeof d.content === 'string') { content += d.content; delta(d.content); }
      for (const part of d.tool_calls || []) {
        if (!Number.isInteger(part.index) || part.index < 0 || part.index > 15) throw new Error('工具调用索引无效');
        const call = calls.get(part.index) || { id: '', type: 'function', function: { name: '', arguments: '' } };
        if (part.id) call.id = part.id;
        if (part.function?.name) call.function.name += part.function.name;
        if (part.function?.arguments) call.function.arguments += part.function.arguments;
        if (call.function.arguments.length > 100000) throw new Error('工具参数过大');
        calls.set(part.index, call);
      }
    };
    await this.readStream(response, signal, text => {
      // 仅对新增解码片段替换 CRLF，避免每次 chunk 都重扫整段 buffer。
      const part = text.replace(/\r\n/g, '\n');
      buffer = buffer.endsWith('\r') && part.startsWith('\n') ? buffer.slice(0, -1) + '\n' + part.slice(1) : buffer + part;
      let boundary: number;
      while (!doneMarker && (boundary = buffer.indexOf('\n\n')) >= 0) { consume(buffer.slice(0, boundary)); buffer = buffer.slice(boundary + 2); }
      return doneMarker;
    }, () => {
      if (buffer.trim() && !doneMarker) consume(buffer);
    });
    if (!finishReason) throw new Error('模型响应中断，未执行本轮工具调用');
    const toolCalls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, c]) => c);
    if (toolCalls.some(c => !c.id || !c.function.name)) throw new Error('工具调用缺少 ID 或名称');
    if (new Set(toolCalls.map(c => c.id)).size !== toolCalls.length) throw new Error('模型返回重复工具调用 ID');
    return { message: { role: 'assistant', content: content || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, finishReason, reasoningCharacters };
  }
}
