import React, { useEffect, useState } from 'react';
import type { Api, FileReference, Mode, Settings, ThinkingMode } from '../shared/types';
import { contextReserved } from '../shared/context';
import type { ContinuationPreview } from '../shared/continuation';
import { stopLabels } from '../shared/continuation';
import { maxPromptLength } from '../shared/validation';
import { ContextBudgetNotice, useContextEstimate } from './context-usage';
import { modeLabels } from './reliability';

export function ContinuationDialog({ api, projectId, taskId, extraGoal, model, modelMaxContext, settings, thinking, references, composerMode, close, resumed }: {
  api: Api; projectId: string; taskId: string; extraGoal: string; model: string; modelMaxContext?: number; composerMode: Mode;
  settings: Pick<Settings, 'contextLength' | 'maxTokens'>; thinking?: ThinkingMode; references: FileReference[];
  close: () => void; resumed: (mode: Mode) => void;
}) {
  const [preview, setPreview] = useState<ContinuationPreview>(), [goal, setGoal] = useState<string>(), [error, setError] = useState(''), [loading, setLoading] = useState(false), [sending, setSending] = useState(false), [attempt, retry] = useState(0);
  const [confirmedMode, setConfirmedMode] = useState('');
  const goalLength = goal?.trim().length ?? 0;
  const resumeMode = preview?.checkpoint.mode;
  const modeMismatch = !!resumeMode && composerMode !== resumeMode;
  const modeKey = preview ? JSON.stringify([preview.version, composerMode, resumeMode]) : '';
  const modeConfirmed = !modeMismatch || confirmedMode === modeKey;
  const forecast = useContextEstimate(api, preview && model ? {
    projectId, taskId, mode: preview.checkpoint.mode, model, references, continuation: { runId: preview.runId, version: preview.version },
  } : undefined, goal ?? '', modelMaxContext, settings);
  useEffect(() => {
    let active = true; setLoading(true); setError(''); setPreview(undefined); setConfirmedMode('');
    api.continuationPreview(taskId).then(value => { if (active) { setPreview(value); setGoal(old => old ?? [value.goal, extraGoal.trim() && `补充要求：${extraGoal}`].filter(Boolean).join('\n\n')); } }, e => { if (active) setError(e.message); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [taskId, attempt]);
  const start = async () => {
    if (!preview || !resumeMode || !modeConfirmed || !goal || !goalLength || goalLength > maxPromptLength) return;
    setSending(true); setError('');
    try { await api.resumeTask({ taskId, runId: preview.runId, version: preview.version, goal, model, thinking, references }); resumed(resumeMode); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setSending(false); }
  };
  return <div className="modal-backdrop"><section className="continuation-modal" role="dialog" aria-modal="true" aria-label="整理上下文并续接"><header><strong>整理上下文并续接</strong><button disabled={sending} onClick={close}>关闭</button></header>
    {loading && <p>读取任务记录并核对当前文件…</p>}
    {preview && resumeMode && <><p>{stopLabels[preview.checkpoint.reason]}{preview.checkpoint.step ? ` · 第 ${preview.checkpoint.step} 步` : ''}。新轮次使用下面的目标和核对记录，完整聊天历史仍保留。</p>
      <p><strong>续接沿用上一轮的{modeLabels[resumeMode]}模式。</strong>{resumeMode === 'execute' ? '本轮可修改项目文件，终端命令仍需逐条确认。' : '本轮为只读。'}</p>
      {modeMismatch && <label className="continuation-mode-confirm"><input type="checkbox" checked={modeConfirmed} disabled={sending}
        onChange={e => setConfirmedMode(e.target.checked ? modeKey : '')}/>输入框当前为{modeLabels[composerMode]}模式，我确认以{modeLabels[resumeMode]}模式续接。</label>}
      <label>续接目标、约束与验收条件<textarea aria-label="续接目标与约束" value={goal || ''} onChange={e => setGoal(e.target.value)} disabled={sending}/></label>
      <small>{goalLength} / {maxPromptLength} 字符 · 请保留仍适用的限制和未完成事项。使用模型：{model || '未选择'}</small>
      {!!references.length && <p>本轮附带 {references.length} 项文件引用，发送时会重新校验。</p>}
      {preview.requiresGoal && <p role="alert">历史要求过长或记录不完整，不能自动带入全部目标。请对照聊天历史，在上方明确整理本轮目标与约束后续接。</p>}
      <details open><summary>已核验记录与当前文件</summary>{preview.files.length ? <ul>{preview.files.map((f, i) => <li key={f.path}>{f.path} · 历史状态 {preview.checkpoint.files[i].state} · {f.state === 'unavailable' ? '当前无法读取' : f.state === 'missing' ? '当前不存在' : f.matchesCheckpoint ? '版本与记录一致' : '版本已变化，需重新读取'}</li>)}</ul> : <p>没有已记录的目标文件，继续时仍需先读取项目。</p>}</details>
      <details><summary>命令、失败和待办线索</summary><pre>{JSON.stringify({ commands: preview.checkpoint.commands, issues: preview.checkpoint.issues, unverifiedNotes: preview.checkpoint.notes }, null, 2)}</pre></details>
      {Object.values(preview.checkpoint.omitted).some(n => n > 0) && <p>摘要仅包含近期记录，省略数量：文件 {preview.checkpoint.omitted.files}、命令 {preview.checkpoint.omitted.commands}、失败/拒绝 {preview.checkpoint.omitted.issues}、待办线索 {preview.checkpoint.omitted.notes}。完整记录仍在历史中，请据此收窄续接目标。</p>}
      {forecast.usage && <p>续接占用约 {contextReserved(forecast.usage).toLocaleString()} / {forecast.usage.contextLength.toLocaleString()} Token，含续接摘要、文件引用、工具和预留。</p>}
      <ContextBudgetNotice usage={forecast.usage} subject="续接轮次"/>
      {forecast.loading && <p role="status">正在估算续接上下文…</p>}
      {forecast.error && <p role="status">无法估算续接上下文。{forecast.error.replace(/^Error invoking remote method '[^']+': Error: /, '')}</p>}
      {!!preview.pendingFollowups && <p>另有 {preview.pendingFollowups} 条追加要求，仍保留在原队列。</p>}
      <small>先重新核对文件，不重放历史工具和命令，不沿用旧的命令批准。</small>
    </>}
    {error && <p role="alert">{error}</p>}
    <footer><button disabled={loading || sending} onClick={() => retry(n => n + 1)}>重新核对摘要</button><button className="primary" disabled={loading || sending || !preview || !modeConfirmed || !goalLength || goalLength > maxPromptLength || !model} onClick={() => void start()}>{sending ? '准备续接…' : '按此目标创建续接轮次'}</button></footer>
  </section></div>;
}
