import React, { useEffect, useRef, useState } from 'react';
import { Check, Cpu, FlaskConical, HardDrive, LoaderCircle, Palette, RefreshCw, RotateCcw, Settings2, SlidersHorizontal, X } from 'lucide-react';
import type { Api, LocalModel, Settings, Snapshot } from '../shared/types';
import { busyStatuses } from '../shared/types';
import { changeModelService, modelServiceName } from '../shared/model-service';
import { ThemePicker } from './appearance';
import { AppMaintenance } from './app-maintenance';
import { ModelEvaluation } from './model-evaluation';
import { ProviderSelector } from './provider-selector';
import type { Panels } from './panel-layout';
import './settings-dialog.css';

const pages = [
  { id: 'models', label: '模型连接', icon: Cpu },
  { id: 'parameters', label: '运行参数', icon: SlidersHorizontal },
  { id: 'evaluation', label: '能力实测', icon: FlaskConical },
  { id: 'appearance', label: '外观与布局', icon: Palette },
  { id: 'maintenance', label: '应用与诊断', icon: HardDrive },
] as const;
export type SettingsPage = typeof pages[number]['id'];

function LayoutSettings({ panels, save }: { panels: Panels; save: (value: Panels) => void }) {
  return <>
    <ThemePicker/>
    <div className="settings-section-heading"><span>工作区布局</span><small>即时生效，自动保存</small></div>
    <div className="layout-options">
      <label>显示项目侧栏<input type="checkbox" checked={!panels.hideLeft} onChange={e => save({ ...panels, hideLeft: !e.target.checked })}/></label>
      <label>打开项目时显示任务工作区<input type="checkbox" checked={!panels.hideRight} onChange={e => save({ ...panels, hideRight: !e.target.checked })}/></label>
    </div>
    <p className="settings-hint">拖动两侧分隔线调整宽度，双击恢复单侧默认宽度。也可以用 Tab 选中分隔线，再用左右方向键调整。</p>
    <button className="outline reset-panels" onClick={() => save({})}><RotateCcw size={14}/>恢复默认布局</button>
  </>;
}

export function SettingsDialog({ api, state, initialPage, panels, savePanels, close, fail }: {
  api: Api; state: Snapshot; initialPage: SettingsPage; panels: Panels; savePanels: (value: Panels) => void;
  close: () => void; fail: (e: unknown) => void;
}) {
  const [page, setPage] = useState(initialPage);
  const dialog = useRef<HTMLElement>(null);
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
  const changed = (Object.keys(draft) as (keyof Settings)[]).some(key => draft[key] !== state.settings[key]);
  const showSave = changed || page === 'models' || page === 'parameters';
  const field = (key: keyof Settings, value: string | number) => setDraft(s => ({ ...s, [key]: value }));
  const perform = async (fn: () => Promise<void>) => { catalogGeneration.current++; setWorking(true); setFeedback(''); try { await fn(); } catch (e) { setConnected(false); fail(e); } finally { setWorking(false); } };
  useEffect(() => { const generation = ++catalogGeneration.current; api.models().then(m => { if (generation === catalogGeneration.current) { setModels(m); setConnected(true); } }).catch(() => {}); return () => { catalogGeneration.current++; }; }, []);
  // 支持 Esc 关闭（未处于请求中时），并在关闭后归还焦点给触发按钮。
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    dialog.current?.querySelector<HTMLButtonElement>('[aria-current="page"]')?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Tab' && !event.defaultPrevented && dialog.current?.contains(event.target as Node)) {
        const controls = Array.from(dialog.current.querySelectorAll<HTMLElement>('button:enabled, input:enabled, select:enabled, summary'))
          .filter(el => el.getClientRects().length && (!(el instanceof HTMLInputElement) || el.type !== 'radio' || el.checked));
        const first = controls[0], last = controls.at(-1);
        if (event.shiftKey && event.target === first) { event.preventDefault(); last?.focus(); }
        if (!event.shiftKey && event.target === last) { event.preventDefault(); first?.focus(); }
      }
      if (event.key === 'Escape' && !workingRef.current) { event.preventDefault(); close(); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (opener?.isConnected) opener.focus();
    };
  }, []);
  return <div className="modal-backdrop" onClick={e => { if (e.target === e.currentTarget && !working) close(); }}><section ref={dialog} className="settings-modal" role="dialog" aria-modal="true" aria-label="模型与设置"><header><div><span className="settings-icon"><Settings2 size={22}/></span><div><h2>模型与设置</h2></div></div><button aria-label="关闭设置" disabled={working} onClick={close}><X size={19}/></button></header>
    {locked && <div className="locked-note">任务或实测期间，模型配置已锁定，仍可切换外观。</div>}
    <div className="settings-content">
      <nav aria-label="设置分类" className="settings-nav">
        {pages.map(({ id, label, icon: Icon }) => <button key={id} type="button" data-page={id}
          aria-current={page === id ? 'page' : undefined} onClick={() => setPage(id)}>
          <Icon size={16}/>{label}{id === 'evaluation' && state.evaluations?.some(r => r.status === 'running') && <i className="green-dot"/>}
        </button>)}
      </nav>
      <div className="settings-body" hidden={page !== 'models'}>
      <div className="settings-section-heading"><span>连接 {modelServiceName(draft)}</span><small className={connected ? 'connected' : ''}><i className={connected ? 'green-dot' : 'gray-dot'}/>{connected ? '服务可达' : '尚未连接'}</small></div>
      <fieldset disabled={locked || working}><ProviderSelector value={draft.provider || 'lmstudio'} disabled={locked || working} onChange={provider => { setDraft(changeModelService(draft, provider)); connectionChanged(); }}/><label>服务地址<input value={draft.baseUrl} placeholder={draft.provider === 'ollama' ? 'http://127.0.0.1:11434' : 'http://127.0.0.1:1234'} onChange={e => { field('baseUrl', e.target.value); connectionChanged(); }}/></label><label>访问令牌 <small>可选，使用系统加密存储</small><input type="password" autoComplete="off" value={draft.token} placeholder="未启用认证时留空" onChange={e => { field('token', e.target.value); connectionChanged(); }}/></label><button className="outline connect-button" onClick={() => perform(async () => { await api.saveSettings(draft); const m = await api.models(); setModels(m); setConnected(true); setFeedback(`连接成功，发现 ${m.length} 个语言模型`); })}><RefreshCw size={14} className={working ? 'spin' : ''}/>保存并检测连接</button></fieldset>
      <div className="settings-section-heading"><span>本地模型</span><small>{models.length} 个可用</small></div>
      <fieldset disabled={locked || working}><label>默认模型<select value={draft.model} onChange={e => field('model', e.target.value)}><option value="">选择一个模型</option>{draft.model && !models.some(m => m.key === draft.model) && <option value={draft.model}>{draft.model}</option>}{models.map(m => <option key={m.key} value={m.key} disabled={m.toolUse === false}>{m.name}</option>)}</select></label></fieldset>
      <div className="models-list">{models.map(m => {
        const targetContext = Math.min(draft.contextLength, m.maxContext);
        const mismatch = m.instances.length > 0 && m.instances.some(i => i.contextLength !== targetContext);
        return <div key={m.key} className="model-row"><span className="model-icon"><HardDrive size={17}/></span><div><strong>{m.name}</strong><small>{(m.size / 1024 ** 3).toFixed(1)} GB · {m.toolUse === false ? '不支持工具调用' : m.toolUse ? '支持工具调用' : '工具能力待检测'} · {m.instances.length ? `已加载（上下文 ${m.instances.map(i => i.contextLength).join(' / ')}）` : '未加载'}</small></div><div className="model-actions">{m.instances.length ? <>{mismatch && m.toolUse !== false && <button disabled={locked || working || !connected} onClick={() => perform(async () => { await api.saveSettings(draft); await api.loadModel(m.key); setModels(await api.models()); })}>同步加载</button>}{m.instances.map(i => <button key={i.id} disabled={locked || working || !connected} title={i.id} onClick={() => perform(async () => { await api.unloadModel(i.id); setModels(await api.models()); })}>卸载</button>)}</> : <button disabled={locked || working || !connected || m.toolUse === false} onClick={() => perform(async () => { await api.saveSettings(draft); await api.loadModel(m.key); setModels(await api.models()); })}>加载</button>}</div></div>;
      })}{!models.length && <p className="models-empty">在 {modelServiceName(draft)} 中下载支持工具调用的本地模型并启动服务，<br/>然后点击“保存并检测连接”。</p>}</div>
      </div>
      <div className="settings-body" hidden={page !== 'parameters'}>
      <div className="settings-section-heading"><span>运行参数</span><small>模型任务开始后固定</small></div><fieldset className="parameter-grid" disabled={locked || working}>
        {draft.provider !== 'ollama' && <label>思考模式<select aria-label="思考模式" value={draft.lmStudioReasoning || 'auto'} onChange={e => field('lmStudioReasoning', e.target.value)}><option value="auto">跟随模型默认</option><option value="off">关闭思考</option></select></label>}
        {([{ key: 'contextLength', label: '上下文长度', min: 4096, max: 262144, step: 1024 }, { key: 'maxTokens', label: '最大输出 Token', min: 128, max: 16384, step: 128 }, { key: 'temperature', label: '温度', min: 0, max: 2, step: 0.1 }, { key: 'maxSteps', label: '最大执行步数', min: 1, max: 100, step: 1 }, { key: 'commandTimeout', label: '命令超时（秒）', min: 1, max: 600, step: 1 }] as const).map(p => <label key={p.key}>{p.label}<input type="number" min={p.min} max={p.max} step={p.step} value={draft[p.key]} onChange={e => field(p.key, Number(e.target.value))}/></label>)}
      </fieldset><p className="settings-hint">发送任务时若已加载实例的上下文与 Jalo 设置不一致，会自动卸载并按 Jalo 设置重新加载以保持一致。执行任务还需容纳工具定义、历史和输出预留，建议从 16384 开始。</p>
      {draft.provider !== 'ollama' && <p className="settings-hint">关闭思考适用于支持该选项的模型，从下一次任务或实测请求生效，无需重新加载。若模型只返回思考而无正文，可先关闭思考再实测。</p>}
      </div>
      <div className="settings-body" hidden={page !== 'evaluation'}>
      <ModelEvaluation reports={state.evaluations || []} api={api} disabled={tasksBusy || working} model={draft.model} start={async () => { await api.saveSettings(draft); await api.startEvaluation(); }} fail={fail}/>
      </div>
      <div className="settings-body" hidden={page !== 'appearance'}><LayoutSettings panels={panels} save={savePanels}/></div>
      <div className="settings-body" hidden={page !== 'maintenance'}><AppMaintenance api={api}/></div>
    </div>
    <footer>
      <span role="status">{changed ? '有未保存的模型配置' : showSave ? feedback || '模型配置保存在这台 Mac 上' : ''}</span>
      {showSave ? <button className="primary" disabled={locked || working} onClick={() => perform(async () => { await api.saveSettings(draft); close(); })}>
        {working ? <LoaderCircle size={15} className="spin"/> : <Check size={15}/>}保存模型配置
      </button> : <button className="primary" disabled={working} onClick={close}>完成</button>}
    </footer>
  </section></div>;
}
