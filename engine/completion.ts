import type { Mode, RunEvidence } from '../shared/types';

// 仅拒绝缺少实际证据的执行声明；普通回复文本绝不解析为可执行调用。
export function unsupportedCompletion(text: string, evidence: RunEvidence, mode: Mode = 'execute'): string | undefined {
  const normalized = text.replace(/\\_/g, '_');
  const toolNames = 'find_vue_elements|edit_vue_element|read_file|read_task_attachment|list_directory|search_files|edit_file|replace_lines|write_file|command_status|run_command|show_changes';
  const transcript = new RegExp(`(?:工具\\s*[:：]\\s*(${toolNames})|(${toolNames})\\s+tool\\s*[:：]|<tool_call>\\s*\\{[^}]*"name"\\s*:\\s*"(${toolNames})")`, 'gi');
  const claimed = [...normalized.matchAll(transcript)].map(m => m[1] || m[2] || m[3]);
  const missing = claimed.filter(name => !evidence.successfulTools.includes(name));
  if (missing.length) return `回复描述了 ${[...new Set(missing)].join('、')} 的执行结果，但本轮没有这些工具的成功记录。`;
  // 审查模式下模型会客观描述 diff 中的增删改，仅拦截明确的第一人称修改动作声明或伪造写入工具。
  const mutation = mode === 'review'
    ? /(?:(?:我|本人)已(?:经)?(?:为你|帮你|直接)?(?:完成)?(?:修改|更新|删除|移除|创建|替换|写入|保存|修复)|已(?:为你|帮你|直接)(?:修改|更新|删除|移除|创建|替换|写入|保存|修复)|\bI\s+(?:have\s+)?(?:updated|modified|deleted|removed|created|saved|fixed)\b)/i
    : /(?:(?<!未|没有|尚未|并非|并未)已(?:经)?(?:成功)?(?:完成)?\s*(?:修改|更新|删除|移除|创建|替换|写入|保存)|(?:文件|代码|按钮|内容)[^\n。]{0,40}(?:(?<!未|没有|尚未|并非|并未)已(?:被)?(?:修改|更新|删除|移除|写入)|(?<!未|没有|尚未)被移除)|\b(?<!not\s+|never\s+)(?:updated|modified|deleted|removed|created|saved)\s+(?:the\s+)?(?:files?|code|buttons?|content|[\w./-]+\.[\w]+)\b|\b(?:files?|code|buttons?|content)\s+(?:(?:has|have)\s+been|was|were|is|are)\s+(?!not\b|never\b)(?:updated|modified|deleted|removed|created|saved)\b)/i;
  // 引用中的代码数据与单独状态词不算作执行动作声明。
  const narrative = normalized.replace(/```[\s\S]*?```/g, '').replace(/`([^`\n]*)`/g, (_match, code: string) => /^[\w./-]+\.[\w]+$/.test(code) ? code : '');
  if (!evidence.changedFiles.length && (mutation.test(narrative) || claimed.some(name => ['write_file', 'edit_file', 'replace_lines', 'edit_vue_element'].includes(name)))) {
    return '回复声称完成了文件修改，但本轮没有产生实际文件差异。';
  }
  return undefined;
}
