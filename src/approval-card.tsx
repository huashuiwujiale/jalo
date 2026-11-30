import React from 'react';
import { ArrowRight, ShieldCheck } from 'lucide-react';
import type { Approval } from '../shared/types';

export function ApprovalCard({ approval, onDecision }: { approval: Approval; onDecision: (allow: boolean) => void }) {
  return <div className="approval" role="alertdialog" aria-label="需要确认终端命令">
    <div><ShieldCheck size={17}/><strong>需要确认终端命令</strong><span>{approval.background ? '后台 · 最长 24 小时' : `${approval.timeout}s 超时`}{approval.tty ? ' · 交互终端' : ''}</span></div>
    <pre>{approval.command}</pre>
    <small>工作目录：{approval.cwd}<br/>命令以你的系统用户权限运行。</small>
    <footer><button onClick={() => onDecision(false)}>拒绝</button><button className="primary" onClick={() => onDecision(true)}>允许执行<ArrowRight size={14}/></button></footer>
  </div>;
}
