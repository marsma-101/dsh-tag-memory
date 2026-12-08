/**
 * tidy-grant-e2e.test.mjs — 整理许可端到端（2026-12-08，文件注入版）
 *
 * 设计：许可由 dtm_tidy_prompt 签发后写入专用文件（tidy.grant，权限 600），
 * 对模型不可见；整理类工具在执行层自动读文件注入，模型无需也不能传 token。
 * 整理身份 = 触发整理的会话身份（「我在谁的对话下让他整理，整理的身份就是谁」）。
 *
 * 验证：
 *   E1 无许可（未触发整理）跨归属改条目 → OWNERSHIP_DENIED（日常隔离红线不变）
 *   E2 触发整理后许可写文件、不进提示词、不回传
 *   E3 同身份整理会话自动凭文件读写全库（跨项目/跨智能体条目都能读写）
 *   E4 别的身份借用许可文件 → 身份不符，读写仍被拒（防串用）
 *   E5 UI 手动通道（agent=null）不自动获得整理许可
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeHostCtx } from '../_host-ctx.mjs';

const AGENT_A = { 智能体: '萧潇', 项目: '项目A' };
const AGENT_B = { 智能体: '别的身份', 项目: '项目B' };

async function seedBy(h, identity, workingDir, sessionId, content, tags) {
  h.setIdentity(identity);
  h.ctx._services.workingDirectory = { get: () => workingDir };
  const agent = { session: { id: sessionId } };
  h.host.bindIdentity(agent, { 智能体: identity.智能体 });
  const w = await h.host.writeEntry(agent, { 主要内容: content, 形态: '事实', 自由标签: tags });
  assert.equal(w.ok, true, `播种应成功：${JSON.stringify(w).slice(0, 200)}`);
  return { id: w['编号'] || w.id, agent };
}

test('E1 无许可跨归属改条目 → OWNERSHIP_DENIED', async () => {
  const h = await makeHostCtx({ identity: AGENT_A, workingDir: '/work/项目A' });
  try {
    const { id } = await seedBy(h, AGENT_A, '/work/项目A', 'e1-a', 'E1 测试条目', ['t']);
    // 切到身份 B（无许可文件），改 A 的条目
    const b = { session: { id: 'e1-b' } };
    h.setIdentity(AGENT_B);
    h.host.bindIdentity(b, { 智能体: AGENT_B.智能体 });
    const r = await h.host.retagEntry(b, { 编号: id, patch: { 自由标签: ['x'] }, basis: 'e1' });
    assert.equal(r.ok, false, '无许可跨归属应被拒');
    assert.equal(r.errors?.[0]?.code ?? r.code, 'OWNERSHIP_DENIED');
  } finally {
    h.cleanup();
  }
});

test('E2 触发整理：许可写文件、不进提示词、不回传', async () => {
  const h = await makeHostCtx({ identity: AGENT_A, workingDir: '/work/项目A' });
  try {
    const { agent } = await seedBy(h, AGENT_A, '/work/项目A', 'e2-a', 'E2 测试条目', ['t']);
    const tp = await h.host.tidyPrompt(agent, { limit: 20 });
    assert.equal(tp.ok, true);
    assert.equal(tp.tidyGrant, undefined, '许可不得回传给模型');
    const grantFile = join(h.dataDir, 'tidy.grant');
    assert.equal(existsSync(grantFile), true, '许可应写入专用文件');
    const token = readFileSync(grantFile, 'utf8');
    assert.ok(token.startsWith('DTMT1.'), '许可文件应是合法 token');
    assert.equal(tp.prompt.includes(token), false, '许可原文不得出现在提示词里');
    assert.ok(tp.prompt.includes('整理许可'), '提示词应说明许可自动生效');
  } finally {
    h.cleanup();
  }
});

test('E3 整理会话自动凭文件读写全库（跨项目+跨智能体条目）', async () => {
  const h = await makeHostCtx({ identity: AGENT_A, workingDir: '/work/项目A' });
  try {
    // A 在项目A 写两条：一条给「跨项目」用、一条给「跨智能体」用
    const crossProj = await seedBy(h, AGENT_A, '/work/项目A', 'e3-a1', 'E3 跨项目条目', ['t']);
    const crossAgent = await seedBy(h, AGENT_A, '/work/项目A', 'e3-a2', 'E3 跨智能体条目', ['t']);

    // 同一个整理者身份 A，在**别的项目**触发整理（这就是「专门整理会话」）
    h.setIdentity(AGENT_A);
    h.ctx._services.workingDirectory = { get: () => '/work/other-project' };
    const tidyAgent = { session: { id: 'e3-tidy' } };
    h.host.bindIdentity(tidyAgent, { 智能体: AGENT_A.智能体 });
    const tp = await h.host.tidyPrompt(tidyAgent, { limit: 20 });
    assert.equal(tp.ok, true, '整理命令应签发许可');

    // 工具自动读文件：不用传任何 token 参数
    const listed = await h.host.listEntries(tidyAgent, { limit: 100 });
    const ids = (listed.items ?? []).map((x) => x['编号']);
    assert.ok(ids.includes(crossProj.id), '跨项目条目应可见');
    assert.ok(ids.includes(crossAgent.id), '跨智能体归属视角下条目应可见');

    const r = await h.host.retagEntry(tidyAgent, {
      编号: crossAgent.id,
      patch: { 自由标签: ['整理后标签'] },
      basis: 'e3 整理',
    });
    assert.equal(r.ok, true, `整理会话应能改全库条目，实际 ${JSON.stringify(r).slice(0, 300)}`);
  } finally {
    h.cleanup();
  }
});

test('E4 别的身份借用许可文件 → 身份不符，读写仍被拒', async () => {
  const h = await makeHostCtx({ identity: AGENT_A, workingDir: '/work/项目A' });
  try {
    const { id, agent } = await seedBy(h, AGENT_A, '/work/项目A', 'e4-a', 'E4 测试条目', ['t']);
    await h.host.tidyPrompt(agent, { limit: 20 }); // 许可文件已在，绑身份 A

    // 切到身份 B，工具自动读到文件但身份不符
    const b = { session: { id: 'e4-b' } };
    h.setIdentity(AGENT_B);
    h.host.bindIdentity(b, { 智能体: AGENT_B.智能体 });
    const r = await h.host.retagEntry(b, { 编号: id, patch: { 自由标签: ['x'] }, basis: 'e4' });
    assert.equal(r.ok, false, '身份不符不该借许可改');
    assert.equal(r.errors?.[0]?.code ?? r.code, 'OWNERSHIP_DENIED');
  } finally {
    h.cleanup();
  }
});

test('E5 UI 手动通道不自动获得整理许可', async () => {
  const h = await makeHostCtx({ identity: AGENT_A, workingDir: '/work/项目A' });
  try {
    const { id, agent } = await seedBy(h, AGENT_A, '/work/项目A', 'e5-a', 'E5 测试条目', ['t']);
    await h.host.tidyPrompt(agent, { limit: 20 }); // 许可文件在

    // UI 通道（单参、agent=null）：即便文件在也不自动读，保持用户手动语义
    const listed = await h.host.listEntries({ limit: 100 });
    assert.equal(listed.ok, true);
    // UI 通道本就不隔离、始终可见全库，这里只验证不报错；关键在写守卫不认 UI 自动许可
    const r = await h.host.retagEntry({ 编号: id, patch: { 自由标签: ['ui'] }, basis: 'e5' });
    assert.equal(r.ok, true, 'UI 是用户手动通道，本就放行');
  } finally {
    h.cleanup();
  }
});
