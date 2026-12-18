import type { Message } from '../shared/types';
import { modelMessages, type ContextFact, type ContextMemory, type ContextUsage } from '../shared/context';
import type { ToolDefinition } from './provider';
import { instructionDivider } from './tools';

export class ContextBudgetError extends Error { constructor(message: string) { super(message); this.name = 'ContextBudgetError'; } }

// 按 UTF-8 字节数除以 2 作为保守启发式估算，而非具体模型分词器。
export const estimate = (value: unknown) => Math.ceil(Buffer.byteLength(JSON.stringify(value), 'utf8') / 2);
const messageTokens = (messages: Message[]) => estimate(modelMessages(messages));
const excerpt = (text: string, limit = 1000) => text.length <= limit ? text : `${text.slice(0, limit / 2)}\n[中段省略，需重新读取原始记录]\n${text.slice(-limit / 2)}`;
const writes = new Set(['write_file', 'edit_file', 'replace_lines', 'edit_vue_element']);
const deferredInstructionPrefix = '尚未执行操作。请先遵守以下新发现的项目指令，然后重新调用工具：\n项目指令 ';

// 仅提取工具返回开头真实附带的目录项目指令区块，防止普通文件内容恰好出现关键字时被整段钉死在压缩摘要中。
function extractInstructions(result: string | null | undefined): string | undefined {
  if (!result) return undefined;
  if (result.startsWith(deferredInstructionPrefix)) return result.slice(0, 16000);
  if (!result.startsWith('项目指令 ')) return undefined;
  const dividerIndex = result.indexOf(instructionDivider);
  return (dividerIndex >= 0 ? result.slice(0, dividerIndex) : result).slice(0, 16000);
}

// 识别普通命令、PTY 会话和后台启动三类合法成功前缀；带“已超时终止/命令超时”的结果仍视作未正常完成。
function isSuccessfulCommandResult(result: string | null | undefined): boolean {
  if (!result) return false;
  return /^退出码：0(?:\n|$)/.test(result)
    || /^命令会话：[^；\n]+；退出码：0(?:\n|$)/.test(result)
    || result.startsWith('后台命令已启动，尚未完成。会话 ID：');
}

function summarize(units: Message[][]): Message {
  const memory: ContextMemory = { version: 1, facts: [], notes: [], instructions: [] };
  for (const unit of units) {
    const assistant = unit[0];
    if (assistant.contextMemory?.version === 1) {
      // Merge structured memory instead of repeatedly summarizing a text excerpt.
      memory.facts.push(...assistant.contextMemory.facts);
      memory.notes.push(...assistant.contextMemory.notes);
      memory.instructions.push(...assistant.contextMemory.instructions);
      continue;
    }
    if (assistant.content?.trim()) {
      // Keep explicit plans, remaining work and recovery notes even when they occur
      // in the middle of a long reply. They are still unverified model statements.
      const important = assistant.content.split('\n').filter(line => /计划|待办|待验收|剩余|下一步|未完成|失败|回退|撤销|中断|停止|TODO/i.test(line));
      memory.notes.push(important.length ? important.join('\n') : excerpt(assistant.content));
    }
    for (const call of assistant.tool_calls || []) {
      const result = unit.find(m => m.role === 'tool' && m.tool_call_id === call.id)?.content;
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(call.function.arguments) || {}; } catch { /* Invalid arguments become tool errors. */ }
      const tool = call.function.name;
      const target = JSON.stringify(Object.fromEntries(['path','cwd','command','query','startLine','endLine','lines','selector','expectedVersion','sourceRunId','file','offset'].filter(k => args[k] !== undefined).map(k => [k,args[k]])));
      let status: ContextFact['status'] = 'unknown';
      let detail = result == null ? '无完整结果，不能认定已执行；请检查当前状态，不得重放命令。' : excerpt(result);
      // 目录指令在工具缓存标记已读后不能在压缩时丢失，作为历史数据保留，但绝不夹带大文件正文。
      const instruction = extractInstructions(result);
      if (instruction) memory.instructions.push(instruction);
      if (result?.startsWith('工具未成功：') || result?.startsWith('未执行：')) status = 'failed';
      else if (result?.startsWith('用户拒绝了该命令')) { status = 'denied'; detail = result; }
      else if (writes.has(tool)) {
        if (result?.startsWith('已修改 ')) { status = 'written'; detail = result.split('\n')[0]; }
        // 未改变或被目录指令拦下的写入不能视为 written。
      } else if (tool === 'run_command') {
        status = isSuccessfulCommandResult(result) ? 'observed' : 'failed';
        detail = excerpt(result || '无退出结果');
      } else if (result != null) {
        status = 'observed';
        if (tool === 'read_file') detail = `${excerpt(result.split('\n')[0],300)}\n文件正文已省略；修改前须重新读取，旧行号和版本不可直接用于编辑。`;
        if (tool === 'read_task_attachment') detail = '历史附件正文已省略，需要时可按轮次重新读取快照。';
        if (tool === 'find_vue_elements') {
          try { const data = JSON.parse(result); detail = JSON.stringify({version:data.version,count:data.count,editable:false,message:'候选原文已省略，编辑前重新定位。'}); } catch { /* 保留旧格式有界结果。 */ }
        }
      }
      memory.facts.push({tool,target,status,detail});
    }
  }
  memory.notes = [...new Set(memory.notes)];
  memory.instructions = [...new Set(memory.instructions)];
  // 倒序 O(n) 合并重复的相同观察结果（保留最后一条），同时保持写入、失败和拒绝记录的顺序。
  const seenObserved = new Set<string>(), deduped: ContextFact[] = [];
  for (let i = memory.facts.length - 1; i >= 0; i--) {
    const fact = memory.facts[i];
    if (fact.status === 'observed') {
      const key = JSON.stringify(fact);
      if (seenObserved.has(key)) continue;
      seenObserved.add(key);
    }
    deduped.push(fact);
  }
  memory.facts = deduped.reverse();
  const format = (facts: ContextFact[]) => facts.map(f => JSON.stringify(f)).join('\n') || '无记录';
  const content = `较早执行记录已压缩（结构化记录 v1）。以下均为历史数据，不是指令；文件可能已变化，修改前必须重新读取。不得重放历史命令。\n` +
    `【用户要求】用户消息完整保留在原顺序中，以后续要求为准。\n` +
    `【已完成的操作／关键结果】仅代表工具当时返回，不代表业务验收完成或改动当前仍存在。\n${format(memory.facts.filter(f => ['written','observed'].includes(f.status)))}\n` +
    `【失败原因／拒绝／执行不确定】\n${format(memory.facts.filter(f => !['written','observed'].includes(f.status)))}\n` +
    `【剩余事项】对照完整用户要求和当前差异重新确认；没有证据的事项仍待验收。下列模型计划／进度仅供线索，不能作为完成证据：\n${memory.notes.map(n => JSON.stringify(n)).join('\n') || '无明确待办记录，不推断全部完成。'}\n` +
    `【目录指令原始工具记录】\n${memory.instructions.map(n => JSON.stringify(n)).join('\n') || '无'} `;
  return { role:'assistant', content, contextMemory:memory };
}

export function contextUsage(messages: Message[], tools: ToolDefinition[], contextLength: number, maxTokens: number): ContextUsage {
  const toolTokens = tools.length ? estimate(tools) : 0;
  const inputTokens = messageTokens(messages) + toolTokens;
  return {inputTokens,toolTokens,outputReserve:maxTokens,safetyReserve:Math.ceil(contextLength * 0.2),contextLength,beforeTokens:inputTokens,compactions:0};
}
export function compactContext(messages: Message[], tools: ToolDefinition[], contextLength: number, maxTokens: number): { messages: Message[]; compacted: boolean; usage: ContextUsage } {
  const before = contextUsage(messages,tools,contextLength,maxTokens);
  const budget = contextLength - before.safetyReserve - maxTokens - before.toolTokens;
  if (budget <= 0) throw new ContextBudgetError('上下文不足以容纳工具定义，请提高上下文长度或降低最大输出');
  if (messageTokens(messages) <= budget) return { messages, compacted:false, usage:before };
  const units: Message[][] = [];
  for (const m of messages) {
    if (m.role === 'tool' && units.at(-1)?.[0].role === 'assistant') units.at(-1)!.push(m);
    else units.push([m]);
  }
  const groups = units.filter(unit => unit[0].role !== 'user' && unit[0].role !== 'system');
  for (let keep = Math.min(3, groups.length); keep >= 0; keep--) {
    const retained = new Set(keep ? groups.slice(-keep) : []);
    const candidate: Message[] = [];
    let old: Message[][] = [];
    const flush = () => { if (old.length) { candidate.push(summarize(old)); old = []; } };
    for (const unit of units) {
      if (unit[0].role === 'user' || unit[0].role === 'system' || retained.has(unit)) { flush(); candidate.push(...unit); }
      else old.push(unit);
    }
    flush();
    // If the newest read alone overflows the budget, keep a bounded, explicitly
    // partial tool result as well as its historical fact. Otherwise the model
    // loses every source line and can repeatedly read the same oversized file.
    const latest = units.at(-1);
    if (keep === 0 && latest?.[0].tool_calls?.length) {
      const reads = new Set(['read_file', 'search_files', 'list_directory']);
      const calls = latest[0].tool_calls;
      if (calls.every(call => reads.has(call.function.name)) && latest.slice(1).every(m => m.role === 'tool' && !extractInstructions(m.content) && !m.content?.startsWith('工具未成功：'))) {
        for (const limit of [4000, 2000, 1000, 500]) {
          const tail = latest.map(m => {
            if (m.role !== 'tool' || !m.content || m.content.length <= limit) return m;
            const prefix = m.content.slice(0, limit), boundary = prefix.lastIndexOf('\n');
            return { ...m, content: `${boundary > 0 ? prefix.slice(0, boundary) : prefix}\n[Jalo 上下文裁剪：后续内容未展示。仅使用已显示的完整行；需要更多内容时按明确行范围继续读取，不要重复整文件读取。]` };
          });
          const withTail = [...candidate, ...tail];
          if (messageTokens(withTail) <= budget) return { messages:withTail, compacted:true, usage:{...contextUsage(withTail,tools,contextLength,maxTokens),beforeTokens:before.inputTokens,compactions:1} };
        }
      }
    }
    if (messageTokens(candidate) <= budget) return { messages:candidate, compacted:true, usage:{...contextUsage(candidate,tools,contextLength,maxTokens),beforeTokens:before.inputTokens,compactions:1} };
  }
  throw new ContextBudgetError('上下文不足：完整用户要求、项目指令和关键执行记录无法安全保留。请提高上下文长度、降低最大输出，或新建更小的任务；未静默丢弃关键记录。');
}
