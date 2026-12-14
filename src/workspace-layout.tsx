import React, { useEffect, useRef, useState } from 'react';
import { PanelLeft, PanelRight } from 'lucide-react';
import { clampWidth, limits, panelLayout, parsePanels, type Panels, type Side } from './panel-layout';
import './workspace-layout.css';

const key = 'jalo.panels';

export function usePanels(onError: (message: string) => void) {
  const [panels, setPanels] = useState<Panels>(() => {
    try { return parsePanels(localStorage.getItem(key)); } catch { return {}; }
  });
  function save(next: Panels) {
    setPanels(next);
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { onError('无法保存布局，本次调整仅在当前窗口生效。'); }
  }
  return { panels, save };
}

export function PanelToggle({ side, hidden, toggle }: { side: Side; hidden: boolean; toggle: () => void }) {
  const Icon = side === 'left' ? PanelLeft : PanelRight;
  const label = (hidden ? '展开' : '收起') + (side === 'left' ? '项目侧栏' : '任务工作区');
  return <button type="button" className="panel-toggle" aria-label={label} aria-expanded={!hidden}
    aria-controls={side === 'left' ? 'projects-panel' : 'task-panel'} title={label} onClick={toggle}><Icon size={17}/></button>;
}

function Divider({ side, width, max, resize, commit }: {
  side: Side; width: number; max: number; resize: (value?: number) => void; commit: (value?: number) => void;
}) {
  const drag = useRef<{ start: number; width: number; pointer: number } | null>(null);
  const direction = side === 'left' ? 1 : -1;
  const bounded = (value: number) => clampWidth(side, value, max);
  return <div role="separator" tabIndex={0} aria-label={side === 'left' ? '项目侧栏宽度' : '任务工作区宽度'}
    aria-orientation="vertical" aria-valuemin={limits[side].min} aria-valuemax={max} aria-valuenow={width}
    className={'divider divider-' + side} title="拖动或使用方向键调整，双击恢复默认宽度"
    onDoubleClick={() => commit()}
    onKeyDown={e => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        commit(bounded(width + (e.key === 'ArrowRight' ? 16 : -16) * direction));
      } else if (e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        commit(e.key === 'Home' ? limits[side].min : max);
      }
    }}
    onPointerDown={e => {
      if (e.button !== 0 || !e.isPrimary) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = { start: e.clientX, width, pointer: e.pointerId };
    }}
    onPointerMove={e => {
      const state = drag.current;
      if (state?.pointer !== e.pointerId) return;
      resize(bounded(state.width + direction * (e.clientX - state.start)));
    }}
    onPointerUp={e => {
      const state = drag.current;
      if (state?.pointer !== e.pointerId) return;
      drag.current = null;
      if (e.clientX !== state.start) commit(bounded(state.width + direction * (e.clientX - state.start)));
    }}
    onLostPointerCapture={() => { drag.current = null; resize(); }}
  />;
}

export function WorkspaceLayout({ panels, save, project, children }: ReturnType<typeof usePanels> & {
  project: boolean; children: React.ReactNode;
}) {
  const [viewport, setViewport] = useState(window.innerWidth);
  const [preview, setPreview] = useState<Panels>();
  useEffect(() => {
    const sync = () => setViewport(window.innerWidth);
    window.addEventListener('resize', sync);
    return () => window.removeEventListener('resize', sync);
  }, []);
  const { left, right, maxLeft, maxRight } = panelLayout({ ...panels, ...preview }, viewport, project);
  function divider(side: Side, width: number, max: number) {
    return width > 0 && <Divider side={side} width={width} max={max}
      resize={value => setPreview(value === undefined ? undefined : { [side]: value })}
      commit={value => { setPreview(undefined); save({ ...panels, [side]: value }); }}/>;
  }
  return <div className="app-shell" data-left={!!left} data-right={!!right}
    style={{ '--left': left + 'px', '--right': right + 'px' } as React.CSSProperties}>
    {children}
    {divider('left', left, maxLeft)}
    {divider('right', right, maxRight)}
  </div>;
}
