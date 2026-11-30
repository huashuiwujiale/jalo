import React, { useMemo, useState } from 'react';
import { ChevronDown, Terminal } from 'lucide-react';
import type { ToolGroup } from './tool-events';
const labels: Record<string, string> = { read_file: '读取文件', list_directory: '浏览目录', search_files: '搜索文件', write_file: '写入文件', edit_file: '修改文件', replace_lines: '替换代码行', find_vue_elements: '定位 Vue 元素', edit_vue_element: '修改 Vue 元素', command_status: '查看命令状态', run_command: '执行命令', show_changes: '查看差异' };
export const ToolCard = React.memo(function ToolCard({ group, active, waiting, defaultOpen = false }: { group: ToolGroup; active: boolean; waiting: boolean; defaultOpen?: boolean }) {
  const [opened, setOpened] = useState(defaultOpen);
  const argsText = group.call.text.slice(group.name.length).trim();
  const parsed = useMemo(() => {
    try { const args = JSON.parse(argsText); return { target: String(args.path || args.command || args.query || args.commandId || ''), args }; }
    catch { return { target: '', args: undefined }; }
  }, [argsText]);
  // 仅在卡片展开时格式化参数和挂载完整结果 DOM，避免长读取/命令结果拖慢虚拟列表测量。
  const parameters = useMemo(() => opened ? (parsed.args ? JSON.stringify(parsed.args, null, 2) : argsText) : '', [opened, parsed.args, argsText]);
  const result = group.result?.text.replace(/^\w+ 结果\n?/, '');
  const failed = group.errors.length > 0 || result?.startsWith('工具未成功：');
  const denied = result?.includes('用户拒绝了该命令');
  const deferred = result?.includes('尚未执行操作。');
  const status = failed ? '未成功' : denied ? '已拒绝' : deferred ? '未执行' : group.result ? '已返回' : active ? waiting && group.name === 'run_command' ? '等待确认' : '执行中' : '未收到结果';
  const errorText = opened ? group.errors.map(e => e.text).filter(text => !result?.includes(text)) : [];
  return <details data-event-id={group.id} data-event-aliases={JSON.stringify([group.result?.id, ...group.errors.map(e => e.id)].filter(Boolean))} className={`tool-event tool-card ${failed ? 'error' : ''}`} onToggle={event => setOpened(event.currentTarget.open)}>
    <summary><Terminal size={14}/><strong>{labels[group.name] || group.name}</strong><span className="tool-target" title={parsed.target}>{parsed.target}</span><small>{status}</small><ChevronDown size={12}/></summary>
    {failed && <p className="tool-card-error">{(group.errors[0]?.text || result || '').split('\n')[0].slice(0, 200)}</p>}
    {opened && <div className="tool-card-body"><h4>调用参数 · {group.name}</h4><pre>{parameters || '无参数'}</pre>
      {errorText.length > 0 && <><h4>错误详情</h4><pre>{errorText.join('\n\n')}</pre></>}
      {result !== undefined && <><h4>执行结果</h4><pre>{result || '（空结果）'}</pre></>}
      {!group.result && <p>{active ? '等待工具返回结果…' : '此次调用没有完整结果记录，不能据此确认执行成功。'}</p>}
    </div>}
  </details>;
}, (a, b) => a.active === b.active && a.waiting === b.waiting && !!a.defaultOpen === !!b.defaultOpen && a.group.call === b.group.call && a.group.result === b.group.result && a.group.errors.length === b.group.errors.length && a.group.errors.every((error, index) => error === b.group.errors[index]));
