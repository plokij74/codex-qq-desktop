'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const E14SubagentUi = require('../src/renderer/e14-subagent-ui');

function makeFakeElement(tag) {
  const classes = new Set();
  const listeners = new Map();
  const children = [];
  return {
    tagName: tag.toUpperCase(),
    className: '',
    textContent: '',
    value: '',
    disabled: false,
    children,
    get firstChild() { return children[0] || null; },
    appendChild(child) { children.push(child); return child; },
    removeChild(child) {
      const idx = children.indexOf(child);
      if (idx >= 0) children.splice(idx, 1);
      return child;
    },
    classList: {
      add(c) { classes.add(c); },
      remove(c) { classes.delete(c); },
      contains(c) { return classes.has(c); },
    },
    addEventListener(type, fn) { listeners.set(type, fn); },
    click() { const fn = listeners.get('click'); if (fn) return fn(); },
  };
}

describe('E14 T6: e14-subagent-ui module', () => {
  it('renders subagent list safely using textContent and subscribes to subagent:event', async () => {
    const els = {
      'e14-modal': makeFakeElement('div'),
      'e14-modal-title': makeFakeElement('strong'),
      'e14-modal-body': makeFakeElement('div'),
      'e14-modal-actions': makeFakeElement('div'),
    };
    els['e14-modal'].classList.add('hidden');

    const fakeDoc = {
      createElement: (tag) => makeFakeElement(tag),
      getElementById: (id) => els[id] || null,
    };

    let subscribed = false;
    let unsubscribed = false;
    const fakeApi = {
      subagents: {
        async list() {
          return {
            ok: true,
            items: [{
              subagentId: 'sa_0123456789abcdef',
              kind: 'explore',
              state: 'completed',
              title: '<script>alert(1)</script>',
              turnCount: 2,
              claimState: 'unclaimed',
              updatedAt: Date.now(),
            }],
          };
        },
        onEvent() {
          subscribed = true;
          return () => { unsubscribed = true; };
        },
      },
    };

    const ui = E14SubagentUi.create({
      document: fakeDoc,
      api: fakeApi,
      getActiveProjectPath: () => 'D:/proj',
      getActiveSession: () => ({ id: 'sess_1' }),
    });

    assert.equal(subscribed, true);
    assert.equal(E14SubagentUi.stateLabel('interrupted_needs_resume'), '中断待恢复');

    await ui.openSubagentPanel();
    assert.equal(els['e14-modal'].classList.contains('hidden'), false);
    assert.equal(els['e14-modal-title'].textContent, '子 Agent 与并行合并');
    // Body has tabs + list
    assert.equal(els['e14-modal-body'].children.length, 2);
    const firstRow = els['e14-modal-body'].children[1].children[0];
    // Raw script tag preserved as literal textContent (no HTML injection)
    assert.equal(firstRow.children[0].textContent, '<script>alert(1)</script>');

    ui.close();
    assert.equal(els['e14-modal'].classList.contains('hidden'), true);
    ui.dispose();
    assert.equal(unsubscribed, true);
  });
});
