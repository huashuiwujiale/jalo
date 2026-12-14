import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveTheme, themePreference, themes } from '../src/themes';

test('missing and retired themes follow the system, explicit choices stay fixed', () => {
  for (const value of [null, 'system', 'retired', 'constructor']) {
    assert.equal(themePreference(value), 'system');
    assert.equal(resolveTheme(themePreference(value), false).scheme, 'light');
    assert.equal(resolveTheme(themePreference(value), true).scheme, 'dark');
  }
  for (const theme of themes) {
    assert.equal(resolveTheme(themePreference(theme.id), true), theme);
    assert.equal(resolveTheme(themePreference(theme.id), false), theme);
  }
});

function luminance(hex: string) {
  assert.match(hex, /^#[0-9a-f]{6}$/i);
  const [r, g, b] = hex.slice(1).match(/../g)!.map(channel => {
    const c = parseInt(channel, 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return r * 0.2126 + g * 0.7152 + b * 0.0722;
}

test('theme IDs are unique and text on primary surfaces has at least 4.5:1 contrast', () => {
  assert.equal(new Set(['system', ...themes.map(t => t.id)]).size, themes.length + 1);
  for (const { id, colors } of themes) {
    const check = (fg: keyof typeof colors, bg: keyof typeof colors) => {
      const a = luminance(colors[fg]), b = luminance(colors[bg]);
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      assert.ok(ratio >= 4.5, `${id} ${fg} on ${bg}: ${ratio.toFixed(2)}`);
    };
    for (const bg of ['sidebar', 'canvas', 'panel', 'surface'] as const) {
      for (const fg of ['text', 'body', 'muted', 'accent'] as const) check(fg, bg);
    }
    check('on-accent', 'accent');
    check('terminal-fg', 'terminal-bg');
  }
});
