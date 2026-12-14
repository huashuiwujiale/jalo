import React from 'react';
import { common, createLowlight } from 'lowlight';
import type { RootContent } from 'hast';

const syntax = createLowlight(common);
syntax.registerAlias({ xml: ['vue'], bash: ['zsh'] });

// Render only text and token classes. Never inject HTML from a reply or grammar.
function tokens(nodes: RootContent[]): React.ReactNode {
  return nodes.map((node, index) => {
    if (node.type === 'text') return node.value;
    if (node.type !== 'element' || node.tagName !== 'span') throw new Error('Unexpected syntax token');
    const names = node.properties.className;
    return <span key={index} className={Array.isArray(names) ? names.join(' ') : undefined}>{tokens(node.children)}</span>;
  });
}

export function highlightCode(text: string, language: string): React.ReactNode {
  try {
    if (!syntax.registered(language)) return text;
    return tokens(syntax.highlight(language, text).children);
  } catch {
    return text;
  }
}
