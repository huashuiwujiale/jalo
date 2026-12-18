import React, { useId, useMemo } from 'react';
import type { Api, Settings, SubmitInput } from '../shared/types';
import { contextReserved, nearContextLimit, type ContextUsage } from '../shared/context';
import { useRemoteResource } from './remote-resource';

const format = new Intl.NumberFormat('zh-CN');
const ratio = (usage: ContextUsage) => Math.ceil(contextReserved(usage) * 100 / usage.contextLength);

export function useContextEstimate(api: Api, input: Omit<SubmitInput, 'prompt'> | undefined, draft: string,
  limit: number | undefined, settings: Pick<Settings, 'contextLength' | 'maxTokens'>, revision?: number) {
  const modelMaxContext = limit && Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
  const key = input ? JSON.stringify([input, modelMaxContext, settings.contextLength, settings.maxTokens, revision]) : '';
  const resource = useRemoteResource(key, () => api.estimateContext({ input: input!, modelMaxContext }));
  const enabled = !!key;
  const draftTokens = useMemo(() => {
    if (!enabled) return 0;
    const bytes = new TextEncoder().encode(JSON.stringify(draft.trim())).byteLength - 2;
    return Math.ceil(bytes / 2);
  }, [draft, enabled]);
  const estimate = resource.value;
  const usage = estimate && {
    ...estimate.usage,
    inputTokens: estimate.usage.inputTokens + draftTokens,
    beforeTokens: estimate.usage.beforeTokens + draftTokens,
  };
  return { usage, estimate, draftTokens, loading: !!key && !estimate && !resource.error, error: resource.error, retry: resource.retry };
}

type Forecast = ReturnType<typeof useContextEstimate>;
export function ContextBudgetNotice({ usage, subject = '下一轮' }: { usage?: ContextUsage; subject?: string }) {
  if (!usage) return null;
  if (usage.outputReserve >= usage.contextLength / 2) {
    return <p className="context-budget-note context-overflow" role="status">{subject}的最大输出需小于上下文容量的一半。请降低最大输出或换用上下文更大的模型。</p>;
  }
  if (!nearContextLimit(usage)) return null;
  const over = contextReserved(usage) > usage.contextLength;
  return <p className={`context-budget-note ${over ? 'context-overflow' : 'context-near'}`} role="status">
    {subject}估算占用 {ratio(usage)}%。{over
      ? '已超出预算。如果压缩历史后仍放不下，本轮会在推理前停止。'
      : '接近上下文上限，可以缩短本轮要求或选用上下文更大的模型。'}
  </p>;
}

function UsageDetails({ usage, forecast }: { usage: ContextUsage; forecast?: Forecast }) {
  const reserved = contextReserved(usage), percent = ratio(usage);
  return <>
    <p className="context-usage-total">预算占用 {percent}% · 剩余 {Math.max(0, 100 - percent)}%</p>
    <progress aria-label="上下文预算占用（含输出和安全预留）" max={usage.contextLength} value={Math.min(reserved, usage.contextLength)}/>
    <dl>
      <div><dt>输入估算</dt><dd>{format.format(usage.inputTokens)} Token</dd></div>
      {forecast?.estimate && <>
        <div><dt>其中草稿文字</dt><dd>{format.format(forecast.draftTokens)}</dd></div>
        <div><dt>其中历史消息</dt><dd>{format.format(forecast.estimate.historyTokens)}</dd></div>
        <div><dt>其中文件引用</dt><dd>{format.format(forecast.estimate.referenceTokens)}</dd></div>
      </>}
      <div><dt>其中工具定义</dt><dd>{format.format(usage.toolTokens)}</dd></div>
      <div><dt>输出预留</dt><dd>{format.format(usage.outputReserve)}</dd></div>
      <div><dt>安全预留</dt><dd>{format.format(usage.safetyReserve)}</dd></div>
      <div><dt>总容量</dt><dd>{format.format(usage.contextLength)} Token</dd></div>
    </dl>
    {!!usage.compactions && <p>本轮压缩 {usage.compactions} 次{usage.beforeTokens > usage.inputTokens && ` · ${format.format(usage.beforeTokens)} → ${format.format(usage.inputTokens)} Token`}</p>}
    {reserved > usage.contextLength && <p className="context-overflow">已超出预算 {format.format(reserved - usage.contextLength)} Token</p>}
  </>;
}

export function ContextMeter({ usage, running = false, forecast }: { usage?: ContextUsage; running?: boolean; forecast?: Forecast }) {
  const id = useId();
  const next = !running ? forecast?.usage : undefined;
  const shown = next || usage;
  const percent = shown ? ratio(shown) : undefined;
  const label = running ? '当前轮次' : next ? '下一轮' : '最近一轮';
  const status = shown ? `${label}上下文估算，预算占用 ${percent}%，剩余 ${Math.max(0, 100 - percent!)}%` : '上下文用量';
  const level = !shown ? 'unknown' : contextReserved(shown) > shown.contextLength || shown.outputReserve >= shown.contextLength / 2
    ? 'over' : nearContextLimit(shown) ? 'near' : 'normal';
  return <>
    <button type="button" className="composer-context" popoverTarget={id} aria-label={status}
      title={shown ? `${status} · 输入 ${format.format(shown.inputTokens)} / ${format.format(shown.contextLength)} Token` : status}
      data-level={level}>
      <span aria-hidden="true" className="context-ring" style={{ '--context-fill': `${Math.min(100, percent ?? 0)}%` } as React.CSSProperties}/>
      {percent !== undefined && <span>{percent}%</span>}
    </button>
    <section id={id} popover="auto" className="context-usage" aria-label="上下文用量详情">
      <strong>{shown ? `${label}上下文估算` : '上下文估算'}</strong>
      {shown && <UsageDetails usage={shown} forecast={next ? forecast : undefined}/>}
      {next && <>
        <small>按文本字节估算，已计入系统与项目指令、输出和安全预留。{!forecast?.estimate?.includesModelLimit && '尚未获取模型上限，暂按 Jalo 设置估算。'}</small>
        {usage && <details className="context-draft"><summary>最近一轮的用量</summary><UsageDetails usage={usage}/></details>}
      </>}
      {!running && forecast?.loading && <p role="status">正在估算下一轮上下文…</p>}
      {!running && forecast?.error && <p role="status">无法估算下一轮上下文。{forecast.error.replace(/^Error invoking remote method '[^']+': Error: /, '')} <button onClick={forecast.retry}>重试估算</button></p>}
      {next && <div className="context-draft"><button onClick={forecast?.retry}>重新估算</button></div>}
      {!shown && running && <p>正在等待本轮上下文统计…</p>}
      {!shown && !running && !forecast?.loading && !forecast?.error && <p>选择模型并准备任务后显示整轮估算。</p>}
    </section>
  </>;
}
