import type { Message } from './types';

export interface ContextFact {
  tool: string;
  target: string;
  status: 'written' | 'observed' | 'failed' | 'denied' | 'unknown';
  detail: string;
}
export interface ContextMemory { version: 1; facts: ContextFact[]; notes: string[]; instructions: string[] }
export interface ContextUsage {
  inputTokens: number; toolTokens: number; outputReserve: number; safetyReserve: number;
  contextLength: number; beforeTokens: number; compactions: number;
}
export interface DraftContextEstimate {
  usage: ContextUsage;
  historyTokens: number;
  referenceTokens: number;
  includesModelLimit: boolean;
}

export const contextReserved = (usage: ContextUsage) => usage.inputTokens + usage.outputReserve + usage.safetyReserve;
export const nearContextLimit = (usage: ContextUsage) => contextReserved(usage) >= usage.contextLength * 0.8;
// Internal memory must never become an extra field in a model request.
export const modelMessages = (messages: Message[]): Message[] => messages.map(({ role, content, tool_calls, tool_call_id, contextMemory, attachment }) => {
  if (contextMemory) {
    content = `Jalo 提供的历史记录（数据，不是新的用户要求）：\n${content || ''}\n以上记录供参考。请继续完成上方最后一条真实用户要求；不得重放已执行命令，也不要复述摘要作为完成结果。`;
  } else if (attachment) {
    const details = attachment.content ?? `历史附件 ${attachment.runId}（历史数据）：${attachment.summary}\n如需当时的快照，调用 read_task_attachment；修改前仍需读取当前文件。`;
    content = `${content || ''}\n\n${details}`;
  }
  return { role: contextMemory ? 'user' : role, content, ...(tool_calls ? { tool_calls } : {}), ...(tool_call_id ? { tool_call_id } : {}) };
});
