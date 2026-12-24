'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { searchSessions, SEARCH_LIMITS } = require('../src/ai/session-search');

describe('E12 T3: full-text search across active messages, plans, trajectories, attachments & compact archives', () => {
  const sessions = [
    {
      id: 's1',
      title: '支付模块重构',
      projectId: 'proj_a',
      updatedAt: 1700000010000,
      messages: [
        {
          id: 'm1',
          role: 'user',
          createdAt: 1700000001000,
          content: '请修复 webhook 签名验证中的时序攻击漏洞',
          parts: [
            { type: 'text', text: '请修复 webhook 签名验证中的时序攻击漏洞' },
            {
              type: 'attachment_ref',
              name: 'webhook-spec-v2.pdf',
              mimeType: 'application/pdf',
              format: 'pdf',
              provenance: { pageRange: '1-5' },
            },
          ],
        },
        {
          id: 'm2',
          role: 'assistant',
          createdAt: 1700000005000,
          content: '已完成排查',
          parts: [
            { type: 'text', text: '已完成排查' },
            { type: 'plan', planId: 'p1', title: '恒定时间比较计划', markdown: '改用 crypto.timingSafeEqual 校验签名' },
          ],
          trajectory: [
            { kind: 'tool', tool: 'write_file', argsSummary: 'src/pay/verify.js', result: 'ok' },
          ],
        },
      ],
    },
    {
      id: 's2',
      title: '前端样式调整',
      projectId: 'proj_b',
      updatedAt: 1700000020000,
      messages: [
        { id: 'm10', role: 'user', createdAt: 1700000015000, content: '调整侧边栏暗色主题' },
      ],
    },
  ];

  const archivesBySession = {
    s1: [
      {
        archiveId: 'cmp_abc123',
        summaryMessageId: 'm_sum_1',
        createdAt: 1700000000500,
        originalMessages: [
          {
            id: 'm_old_1',
            role: 'user',
            createdAt: 1700000000100,
            content: '早期记录：旧版 HMAC-SHA1 回调接口需要下线',
          },
        ],
      },
    ],
  };

  it('matches message text, plan markdown, trajectory, attachment name, and compact archive with locators', () => {
    const rText = searchSessions({ sessions, archivesBySession, query: 'webhook 时序攻击' });
    assert.equal(rText.total, 1);
    assert.equal(rText.hits[0].source, 'active');
    assert.equal(rText.hits[0].partType, 'text');
    assert.equal(rText.hits[0].messageId, 'm1');
    assert.ok(rText.hits[0].matchRanges.length >= 2);

    const rPlan = searchSessions({ sessions, archivesBySession, query: 'timingSafeEqual' });
    assert.equal(rPlan.total, 1);
    assert.equal(rPlan.hits[0].partType, 'plan');
    assert.equal(rPlan.hits[0].messageId, 'm2');

    const rTraj = searchSessions({ sessions, archivesBySession, query: 'src/pay/verify.js' });
    assert.equal(rTraj.total, 1);
    assert.equal(rTraj.hits[0].partType, 'trajectory');

    const rAtt = searchSessions({ sessions, archivesBySession, query: 'webhook-spec-v2.pdf' });
    assert.equal(rAtt.total, 1);
    assert.equal(rAtt.hits[0].partType, 'attachment');

    const rArch = searchSessions({ sessions, archivesBySession, query: 'HMAC-SHA1 下线' });
    assert.equal(rArch.total, 1);
    assert.equal(rArch.hits[0].source, 'compact_archive');
    assert.equal(rArch.hits[0].archiveId, 'cmp_abc123');
    assert.equal(rArch.hits[0].originalMessageId, 'm_old_1');
  });

  it('supports filters by sessionId, projectId, role, sourceTypes, and time range', () => {
    const byProj = searchSessions({
      sessions,
      archivesBySession,
      query: 'webhook',
      filters: { projectId: 'proj_b' },
    });
    assert.equal(byProj.total, 0);

    const byRole = searchSessions({
      sessions,
      archivesBySession,
      query: 'timingSafeEqual',
      filters: { role: 'user' },
    });
    assert.equal(byRole.total, 0);

    const noArch = searchSessions({
      sessions,
      archivesBySession,
      query: 'HMAC-SHA1',
      includeArchives: false,
    });
    assert.equal(noArch.total, 0);

    const byTime = searchSessions({
      sessions,
      archivesBySession,
      query: 'webhook',
      filters: { from: 1700000002000 },
    });
    assert.equal(byTime.total, 0);
  });

  it('enforces bounded result limits and reports truncated flag', () => {
    const manyMessages = Array.from({ length: 150 }, (_, i) => ({
      id: `m_${i}`,
      role: 'user',
      createdAt: 1700000000000 + i,
      content: `needle item number ${i}`,
    }));
    const res = searchSessions({
      sessions: [{ id: 's_big', title: 'Big', messages: manyMessages }],
      query: 'needle',
      limit: 50,
    });
    assert.equal(res.total, 150);
    assert.equal(res.truncated, true);
    assert.equal(res.hits.length, 50);

    const capped = searchSessions({
      sessions: [{ id: 's_big', title: 'Big', messages: manyMessages }],
      query: 'needle',
      limit: 9999,
    });
    assert.ok(capped.hits.length <= SEARCH_LIMITS.MAX_LIMIT);
  });
});
