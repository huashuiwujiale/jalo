import test from 'node:test';
import assert from 'node:assert/strict';
import { panelLayout, parsePanels } from '../src/panel-layout';

test('invalid preferences recover and panel widths stay within limits', () => {
  assert.deepEqual(parsePanels('broken'), {});
  assert.equal(parsePanels('null').left, undefined);
  assert.deepEqual(parsePanels('{"hideLeft":"true","hideRight":true,"left":-1,"right":9000}'),
    { hideLeft: false, hideRight: true, left: 196, right: 660 });
});

test('narrow windows keep a readable conversation and restore preferred widths when expanded', () => {
  const prefs = { left: 356, right: 540 };
  for (const viewport of [1080, 1180, 1200, 1201, 1300, 1440]) {
    const { left, right, maxLeft, maxRight } = panelLayout(prefs, viewport, true);
    assert.ok(viewport - left - right >= 500);
    assert.ok(196 <= left && left <= maxLeft);
    assert.ok(280 <= right && right <= maxRight);
  }
  const expanded = panelLayout(prefs, 1440, true);
  assert.equal(expanded.left, prefs.left);
  assert.equal(expanded.right, prefs.right);
});

test('hidden and unavailable panels release space and preserve the other panel', () => {
  assert.equal(panelLayout({}, 1440, false).right, 0);
  assert.equal(panelLayout({ hideLeft: true }, 1080, true).left, 0);
  assert.equal(panelLayout({ hideLeft: true, right: 550 }, 1080, true).right, 550);
  assert.equal(panelLayout({ hideRight: true, left: 360 }, 1080, true).left, 360);
  assert.equal(panelLayout({}, 1440, true).left, 236);
  assert.equal(panelLayout({}, 1180, true).right, 290);
});
