import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { highlightCode } from '../src/highlight';

test('syntax tokens retain whitespace, literal markup and common language aliases', () => {
  for (const [language, text] of [
    ['ts', '  const result = "<script>alert(1)</script>";\n'],
    ['vue', '<template>\n  <img src="file:///secret">\n</template>\n'],
    ['sql', 'SELECT * FROM records WHERE id = 10;\n'],
    ['java', 'class Demo { int value = 1; }\n'],
    ['py', 'def hello():\n    return "你好"\n'],
  ]) {
    const html = renderToStaticMarkup(highlightCode(text, language));
    assert.match(html, /class="hljs-/);
    assert.doesNotMatch(html, /<script|<img|<template/);
    assert.equal(html.replace(/<\/?span[^>]*>/g, ''), renderToStaticMarkup(text));
  }
});

test('unknown syntax stays plain and safe', () => {
  const text = '<img src="untrusted">\n';
  assert.equal(highlightCode(text, 'unknown-syntax'), text);
});
