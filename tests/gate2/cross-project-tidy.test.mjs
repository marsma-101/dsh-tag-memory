// 跨项目整理开关（2026-12-08）：默认拒绝（红线），用户显式 open 后放行。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { makeHostCtx, BOUND } from '../_host-ctx.mjs'

function setupHome() {
  const home = mkdtempSync(join(tmpdir(), 'qa-dshhome-'))
  const saved = process.env.DSH_HOME
  process.env.DSH_HOME = home
  return {
    home,
    restore() {
      if (saved === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = saved
      rmSync(home, { recursive: true, force: true })
    },
  }
}

const INPUT = {
  主要内容: '跨项目整理测试条目',
  形态: '技能',
  自由标签: ['测试', '验证'],
}

async function makeForeignableCtx(home) {
  // workingDir 的 basename = qa-project，与 BOUND.项目 一致（可写）
  return await makeHostCtx({ identity: BOUND, workingDir: '/work/qa-project', dataDir: join(home, 'data') })
}

test('P1 默认拒绝：无 allowCrossProjectTidy 时，跨项目 retag 报 OWNERSHIP_DENIED', async () => {
  const home = setupHome()
  let h
  try {
    h = await makeForeignableCtx(home.home)
    const w = await h.host.writeEntry(h.agent, INPUT)
    assert.equal(w.ok, true)

    // 换到别的会话工作目录：projectOfSync 变成 other-project
    h.ctx._services.workingDirectory = { get: () => '/work/other-project' }

    const r = await h.host.retagEntry(h.agent, {
      编号: w.id,
      patch: { 自由标签: ['新标签'] },
      basis: '测试跨项目默认拒绝',
    })
    assert.equal(r.ok, false, '默认必须拒绝跨项目修改')
    assert.equal(r.errors?.[0]?.code, 'OWNERSHIP_DENIED', `应为 OWNERSHIP_DENIED，实际 ${JSON.stringify(r.errors)}`)
  } finally {
    h?.cleanup()
    home.restore()
  }
})

test('P2 用户显式开启 allowCrossProjectTidy=true 后，跨项目 retag 放行', async () => {
  const home = setupHome()
  let h
  try {
    // 在 $DSH_HOME/tag-memory-location.json 里显式开开关（用户层配置）
    writeFileSync(join(home.home, 'tag-memory-location.json'), JSON.stringify({ allowCrossProjectTidy: true }), 'utf8')

    h = await makeForeignableCtx(home.home)
    const w = await h.host.writeEntry(h.agent, INPUT)
    assert.equal(w.ok, true)

    h.ctx._services.workingDirectory = { get: () => '/work/other-project' }
    const r = await h.host.retagEntry(h.agent, {
      编号: w.id,
      patch: { 自由标签: ['新标签'] },
      basis: '用户显式开启跨项目整理',
    })
    assert.equal(r.ok, true, `开启后应放行，实际 ${JSON.stringify(r.errors ?? r)}`)

    const listed = await h.host.listEntries({ limit: 100 })
    const item = listed.items.find((it) => it['编号'] === w.id)
    assert.deepEqual(item['自由标签'], ['新标签'], '放开后标签应真的被改')
  } finally {
    h?.cleanup()
    home.restore()
  }
})
