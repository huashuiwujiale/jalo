import React, { useId, useMemo } from 'react';
import type { ContextUsage } from '../shared/context';

const format = new Intl.NumberFormat('zh-CN');

export function ContextMeter({ usage, running = false, nextLimit, draft = '' }: {
  usage?: ContextUsage; running?: boolean; nextLimit?: number; draft?: string;
}) {
  const id = useId();
  const draftTokens = useMemo(() => Math.ceil(new TextEncoder().encode(draft.trim()).byteLength / 2), [draft]);
  const reserved = usage ? usage.inputTokens + usage.outputReserve + usage.safetyReserve : 0;
  const percent = usage ? Math.ceil(reserved / usage.contextLength * 100) : undefined;
  const remaining = Math.max(0, 100 - (percent ?? 0));
  const label = running ? '当前轮次' : '最近一轮';
  const status = usage ? `${label}上下文估算，预算占用 ${percent}%，剩余 ${remaining}%` : '上下文用量';

  return <>
    <button type="button" className="composer-context" popoverTarget={id} aria-label={status}
      title={usage ? `${status} · 输入 ${format.format(usage.inputTokens)} / ${format.format(usage.contextLength)} Token` : status}
      data-level={percent === undefined ? 'unknown' : percent > 100 ? 'over' : percent >= 80 ? 'near' : 'normal'}>
      <span aria-hidden="true" className="context-ring" style={{ '--context-fill': `${Math.min(100, percent ?? 0)}%` } as React.CSSProperties}/>
      {percent !== undefined && <span>{percent}%</span>}
    </button>
    <section id={id} popover="auto" className="context-usage" aria-label="上下文用量详情">
      <strong>{usage ? `${label}上下文估算` : '上下文估算'}</strong>
      {usage ? <>
        <p className="context-usage-total">预算占用 {percent}% · 剩余 {remaining}%</p>
        <progress aria-label="上下文预算占用（含输出和安全预留）" max={usage.contextLength} value={Math.min(reserved, usage.contextLength)}/>
        <dl>
          <div><dt>输入估算</dt><dd>{format.format(usage.inputTokens)} Token</dd></div>
          <div><dt>其中工具定义</dt><dd>{format.format(usage.toolTokens)}</dd></div>
          <div><dt>输出预留</dt><dd>{format.format(usage.outputReserve)}</dd></div>
          <div><dt>安全预留</dt><dd>{format.format(usage.safetyReserve)}</dd></div>
          <div><dt>总容量</dt><dd>{format.format(usage.contextLength)} Token</dd></div>
        </dl>
        {!!usage.compactions && <p>本轮压缩 {usage.compactions} 次{usage.beforeTokens > usage.inputTokens && ` · ${format.format(usage.beforeTokens)} → ${format.format(usage.inputTokens)} Token`}</p>}
        {reserved > usage.contextLength && <p className="context-overflow">已超出预算 {format.format(reserved - usage.contextLength)} Token</p>}
        <small>占用含输出和安全预留，按文本字节估算。</small>
      </> : <p>{running ? '正在等待本轮上下文统计…' : '发送后显示完整上下文用量。'}</p>}
      {!running && (nextLimit !== undefined || draftTokens > 0) && <div className="context-draft">
        {nextLimit !== undefined && <p>下一轮上下文上限约 {format.format(nextLimit)} Token</p>}
        {draftTokens > 0 && <p>草稿文字约 {format.format(draftTokens)} Token</p>}
      </div>}
    </section>
  </>;
}
