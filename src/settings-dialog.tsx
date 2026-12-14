import React, { useEffect, useRef, useState } from 'react';
import { Check, Cpu, HardDrive, LoaderCircle, RefreshCw, X } from 'lucide-react';
import type { Api, LocalModel, Settings, Snapshot } from '../shared/types';
import { busyStatuses } from '../shared/types';
import { changeModelService, modelServiceName } from '../shared/model-service';
import { ThemePicker } from './appearance';
import { AppMaintenance } from './app-maintenance';
import { ModelEvaluation } from './model-evaluation';
import { ProviderSelector } from './provider-selector';

export function SettingsDialog({ api, state, close, fail }: { api: Api; state: Snapshot; close: () => void; fail: (e: unknown) => void }) {
  const [draft, setDraft] = useState<Settings>(state.settings);
  const catalogGeneration = useRef(0);
  const connectionChanged = () => { catalogGeneration.current++; setModels([]); setConnected(false); setFeedback(''); };
  const [models, setModels] = useState<LocalModel[]>([]);
  const [working, setWorking] = useState(false);
  const [connected, setConnected] = useState(false);
  const [feedback, setFeedback] = useState('');
  const workingRef = useRef(working);
  workingRef.current = working;
  const tasksBusy = state.tasks.some(t => busyStatuses.includes(t.status));
  const locked = tasksBusy || !!state.evaluations?.some(r => r.status === 'running');
  const field = (key: keyof Settings, value: string | number) => setDraft(s => ({ ...s, [key]: value }));
  const perform = async (fn: () => Promise<void>) => { catalogGeneration.current++; setWorking(true); setFeedback(''); try { await fn(); } catch (e) { setConnected(false); fail(e); } finally { setWorking(false); } };
  useEffect(() => { const generation = ++catalogGeneration.current; api.models().then(m => { if (generation === catalogGeneration.current) { setModels(m); setConnected(true); } }).catch(() => {}); return () => { catalogGeneration.current++; }; }, []);
  // 支持 Esc 关闭（未处于请求中时），并在关闭后归还焦点给触发按钮。
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !workingRef.current) { event.preventDefault(); close(); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (opener?.isConnected) opener.focus();
    };
  }, []);
  return <div className="modal-backdrop" onClick={e => { if (e.target === e.currentTarget && !working) close(); }}><section className="settings-modal" role="dialog" aria-modal="true" aria-label="模型与设置"><header><div><span className="settings-icon"><Cpu size={22}/></span><div><h2>模型与设置</h2><p>你的模型，你的工作环境。</p></div></div><button aria-label="关闭设置" disabled={working} onClick={close}><X size={19}/></button></header>
    {locked && <div className="locked-note">任务或实测期间，模型配置已锁定，仍可切换外观。</div>}
    <div className="settings-body"><ThemePicker/><div className="settings-section-heading"><span>连接 {modelServiceName(draft)}</span><small className={connected ? 'connected' : ''}><i className={connected ? 'green-dot' : 'gray-dot'}/>{connected ? '服务可达' : '尚未连接'}</small></div>
      <fieldset disabled={locked || working}><ProviderSelector value={draft.provider || 'lmstudio'} disabled={locked || working} onChange={provider => { setDraft(changeModelService(draft, provider)); connectionChanged(); }}/><label>服务地址<input value={draft.baseUrl} placeholder={draft.provider === 'ollama' ? 'http://127.0.0.1:11434' : 'http://127.0.0.1:1234'} onChange={e => { field('baseUrl', e.target.value); connectionChanged(); }}/></label><label>访问令牌 <small>可选，使用系统加密存储</small><input type="password" autoComplete="off" value={draft.token} placeholder="未启用认证时留空" onChange={e => { field('token', e.target.value); connectionChanged(); }}/></label><button className="outline connect-button" onClick={() => perform(async () => { await api.saveSettings(draft); const m = await api.models(); setModels(m); setConnected(true); setFeedback(`连接成功，发现 ${m.length} 个语言模型`); })}><RefreshCw size={14} className={working ? 'spin' : ''}/>保存并检测连接</button></fieldset>
      <div className="settings-section-heading"><span>本地模型</span><small>{models.length} 个可用</small></div>
      <fieldset disabled={locked || working}><label>默认模型<select value={draft.model} onChange={e => field('model', e.target.value)}><option value="">选择一个模型</option>{draft.model && !models.some(m => m.key === draft.model) && <option value={draft.model}>{draft.model}</option>}{models.map(m => <option key={m.key} value={m.key} disabled={m.toolUse === false}>{m.name}</option>)}</select></label></fieldset>
      <div className="models-list">{models.map(m => {
        const targetContext = Math.min(draft.contextLength, m.maxContext);
        const mismatch = m.instances.length > 0 && m.instances.some(i => i.contextLength !== targetContext);
        return <div key={m.key} className="model-row"><span className="model-icon"><HardDrive size={17}/></span><div><strong>{m.name}</strong><small>{(m.size / 1024 ** 3).toFixed(1)} GB · {m.toolUse === false ? '不支持工具调用' : m.toolUse ? '支持工具调用' : '工具能力待检测'} · {m.instances.length ? `已加载（上下文 ${m.instances.map(i => i.contextLength).join(' / ')}）` : '未加载'}</small></div><div className="model-actions">{m.instances.length ? <>{mismatch && m.toolUse !== false && <button disabled={locked || working || !connected} onClick={() => perform(async () => { await api.saveSettings(draft); await api.loadModel(m.key); setModels(await api.models()); })}>同步加载</button>}{m.instances.map(i => <button key={i.id} disabled={locked || working || !connected} title={i.id} onClick={() => perform(async () => { await api.unloadModel(i.id); setModels(await api.models()); })}>卸载</button>)}</> : <button disabled={locked || working || !connected || m.toolUse === false} onClick={() => perform(async () => { await api.saveSettings(draft); await api.loadModel(m.key); setModels(await api.models()); })}>加载</button>}</div></div>;
      })}{!models.length && <p className="models-empty">在 {modelServiceName(draft)} 中下载支持工具调用的本地模型并启动服务，<br/>然后点击“保存并检测连接”。</p>}</div>
      <div className="settings-section-heading"><span>运行参数</span><small>模型任务开始后固定</small></div><fieldset className="parameter-grid" disabled={locked || working}>
        {draft.provider !== 'ollama' && <label>思考模式<select aria-label="思考模式" value={draft.lmStudioReasoning || 'auto'} onChange={e => field('lmStudioReasoning', e.target.value)}><option value="auto">跟随模型默认</option><option value="off">关闭思考</option></select></label>}
        {([{ key: 'contextLength', label: '上下文长度', min: 4096, max: 262144, step: 1024 }, { key: 'maxTokens', label: '最大输出 Token', min: 128, max: 16384, step: 128 }, { key: 'temperature', label: '温度', min: 0, max: 2, step: 0.1 }, { key: 'maxSteps', label: '最大执行步数', min: 1, max: 100, step: 1 }, { key: 'commandTimeout', label: '命令超时（秒）', min: 1, max: 600, step: 1 }] as const).map(p => <label key={p.key}>{p.label}<input type="number" min={p.min} max={p.max} step={p.step} value={draft[p.key]} onChange={e => field(p.key, Number(e.target.value))}/></label>)}
      </fieldset><p className="settings-hint">发送任务时若已加载实例的上下文与 Jalo 设置不一致，会自动卸载并按 Jalo 设置重新加载以保持一致。执行任务还需容纳工具定义、历史和输出预留，建议从 16384 开始。</p>
      {draft.provider !== 'ollama' && <p className="settings-hint">关闭思考适用于支持该选项的模型，从下一次任务或实测请求生效，无需重新加载。若模型只返回思考而无正文，可先关闭思考再实测。</p>}
      <ModelEvaluation reports={state.evaluations || []} api={api} disabled={tasksBusy || working} model={draft.model} start={async () => { await api.saveSettings(draft); await api.startEvaluation(); }} fail={fail}/>
      <AppMaintenance api={api}/>
    </div><footer><span>{feedback || '配置和任务记录保存在这台 Mac 上'}</span><button className="primary" disabled={locked || working} onClick={() => perform(async () => { await api.saveSettings(draft); close(); })}>{working ? <LoaderCircle size={15} className="spin"/> : <Check size={15}/>}保存设置</button></footer>
  </section></div>;
}
