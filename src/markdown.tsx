import React, { useEffect, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { WrapText } from 'lucide-react';
import { CopyButton } from './copy-button';
import { webLink } from '../shared/markdown';

const plugins = [remarkGfm];
const failure = (error: unknown) => error instanceof Error ? error.message : String(error);

// Load grammars only when needed. Defer repeated work while a fence is streaming.
const HighlightedCode = React.memo(function HighlightedCode({ text, language }: { text: string; language: string }) {
  const [result, setResult] = useState<{ text: string; language: string; nodes: React.ReactNode }>();
  useEffect(() => {
    let active = true;
    const timer = setTimeout(() => {
      import('./highlight').then(({ highlightCode }) => {
        if (active) setResult({ text, language, nodes: highlightCode(text, language) });
      }).catch(() => { /* Keep the plain code if the local chunk is unavailable. */ });
    }, 120);
    return () => { active = false; clearTimeout(timer); };
  }, [text, language]);
  return <code className={'language-' + language}>
    {result?.text === text && result.language === language ? result.nodes : text}
  </code>;
});

const CodeBlock: Components['pre'] = ({ node, children }) => {
  const code = node?.children.find(child => child.type === 'element' && child.tagName === 'code');
  const text = code?.type === 'element' ? code.children.filter(child => child.type === 'text').map(child => child.value).join('') : '';
  const classes = code?.type === 'element' ? code.properties.className : undefined;
  const language = (Array.isArray(classes) ? classes.join(' ') : String(classes || '')).match(/(?:^|\s)language-(\S+)/)?.[1];
  const [wrap, setWrap] = useState(false);
  const highlight = language && text.length <= 16384 ? language : undefined;
  return <div className="markdown-code-block" data-wrap={wrap}>
    <div className="markdown-code-header">
      <span>{language || '代码'}</span>
      <button type="button" aria-label="自动换行" aria-pressed={wrap} title="自动换行" onClick={() => setWrap(!wrap)}>
        <WrapText size={14}/>换行
      </button>
      <CopyButton label="复制代码" text={text}/>
    </div>
    <pre>{highlight ? <HighlightedCode language={highlight} text={text}/> : children}</pre>
  </div>;
};

const MarkdownLink: Components['a'] = ({ href, children, title }) => {
  const url = href ? webLink(href) : undefined;
  const [error, setError] = useState<{ url: string; message: string }>();
  if (!url) return <span title={title}>{children}</span>;
  async function open() {
    setError(undefined);
    try { await window.localCode.openLink(url!); }
    catch (value) { setError({ url: url!, message: failure(value) }); }
  }
  return <><a href={url} title={title || url} rel="noopener noreferrer" onClick={event => { event.preventDefault(); void open(); }}>{children}</a>
    {error?.url === url && <span className="markdown-action-error" role="alert">（无法打开链接：{error.message}）</span>}</>;
};

const components: Components = {
  pre: CodeBlock,
  a: MarkdownLink,
  // Model text must not trigger automatic network requests or local image reads.
  img: ({ alt }) => <span className="markdown-image">[图片{alt ? `：${alt}` : ''}]</span>,
  table: ({ children }) => <div className="markdown-table" role="region" aria-label="Markdown 表格" tabIndex={0}><table>{children}</table></div>,
};

/** Historical replies retain their rendered tree while other task state updates. */
export const Markdown = React.memo(function Markdown({ text }: { text: string }) {
  return <div className="markdown-body"><ReactMarkdown remarkPlugins={plugins} components={components} skipHtml
    urlTransform={(url, key) => key === 'href' ? webLink(url) || '' : ''}>{text}</ReactMarkdown></div>;
});
