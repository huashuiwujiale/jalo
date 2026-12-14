import React, { useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';

type CopyResult = { text: string; status: 'pending' | 'copied' | 'error'; error?: string };

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [result, setResult] = useState<CopyResult>();
  const current = result?.text === text ? result : undefined;
  useEffect(() => {
    if (current?.status !== 'copied') return;
    const timer = setTimeout(() => setResult(undefined), 1800);
    return () => clearTimeout(timer);
  }, [current]);

  async function copy() {
    setResult({ text, status: 'pending' });
    try {
      await window.localCode.copyText(text);
      setResult({ text, status: 'copied' });
    } catch (error) {
      setResult({ text, status: 'error', error: error instanceof Error ? error.message : String(error) });
    }
  }

  return <>
    <button type="button" className="copy-button" disabled={current?.status === 'pending'} aria-label={label}
      title={label} onClick={() => void copy()}>
      {current?.status === 'copied' ? <Check size={13}/> : <Copy size={13}/>}
      <span aria-live="polite">{current?.status === 'copied' ? '已复制' : current?.status === 'pending' ? '复制中…' : '复制'}</span>
    </button>
    {current?.status === 'error' && <span className="copy-error" role="alert">复制失败：{current.error}</span>}
  </>;
}
