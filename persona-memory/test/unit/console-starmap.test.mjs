import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { createConsoleApp } from '../../console/app.mjs'
import { mapSvg } from '../../console/starmap-view.js'
import { createStore } from '../../lib/store.mjs'

const pluginDir = fileURLToPath(new URL('../../', import.meta.url))

function fresh(t) {
  const home = mkdtempSync(join(tmpdir(), 'persona-memory-console-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

async function serve(t, home) {
  const app = createConsoleApp({ home, pluginDir })
  await new Promise((r) => app.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => app.close(r)))
  return `http://127.0.0.1:${app.address().port}`
}

const getJson = async (base, path) => {
  const r = await fetch(base + path)
  const j = await r.json()
  return { status: r.status, j }
}

test('记忆星图：四种模式的数据都能画成 SVG，没有 NaN / undefined；空库也不崩', async (t) => {
  const home = fresh(t)
  const store = createStore({ home, pluginDir })
  const a = store.remember({ gist: '主人喜欢喝红茶', detail: '不加糖', why: '以后泡茶用', kind: 'preference', tags: ['主人', '茶', '喜好'], longTerm: true })
  const b = store.remember({ gist: '测试项目当前阶段一', detail: '刚开始', why: '进度', kind: 'note', tags: ['项目', '进度'], factKey: '测试项目.阶段' })
  store.remember({ gist: '测试项目当前阶段二', detail: '做了一半', why: '进度', kind: 'note', tags: ['项目', '进度'], factKey: '测试项目.阶段' })
  store.remember({ gist: '一条普通记事', detail: '没有事实键', why: '看看', kind: 'insight', tags: ['杂记'] })
  // 激活记录 + 会话在跑（把 factKey 节点点亮）
  mkdirSync(join(home, 'state'), { recursive: true })
  writeFileSync(join(home, 'state', 'memory-activation.jsonl'), JSON.stringify({ at: new Date().toISOString(), id: b.id, session: 'door' }) + '\n')
  writeFileSync(join(home, 'state', 'session.json'), JSON.stringify({ startedAt: Date.now() - 60_000, pid: process.pid }))
  // 世界观 + 书的知识点
  mkdirSync(join(home, 'worldview', 'books', 'demo'), { recursive: true })
  writeFileSync(join(home, 'worldview', 'claims.jsonl'), JSON.stringify({
    id: 'wv_1', claim: '先查再答比凭感觉强', topic: '判断', stance: 'believe', confidence: 0.8,
    because: ['踩过坑'], sources: [{ kind: 'self', ref: 'lesson-book' }],
  }) + '\n')
  writeFileSync(join(home, 'worldview', 'books', 'demo', 'points.jsonl'), JSON.stringify({
    id: 'bk_demo_1', book: '示范书', chapter: '第一章', point: '验证比相信重要', quote: '去核一下',
  }) + '\n')

  const base = await serve(t, home)
  const js = await fetch(base + '/starmap-view.js')
  assert.equal(js.status, 200)
  assert.match(await js.text(), /export function mapSvg/)

  const expected = { brain: 1, memory: 4, facts: 2, world: 2 }
  for (const mode of ['brain', 'memory', 'facts', 'world']) {
    const { status, j } = await getJson(base, `/api/starmap?mode=${mode}`)
    assert.equal(status, 200, mode)
    assert.equal(j.ok, true, mode)
    const out = mapSvg(j, mode)
    assert.match(out.svg, /^<svg /, mode)
    assert.ok(!/NaN|undefined|Infinity/.test(out.svg), `${mode} SVG 里不能有 NaN/undefined/Infinity`)
    assert.equal(out.stats.nodes, expected[mode], `${mode} 节点数`)
    assert.ok(out.stats.synapses >= 0)
    if (mode === 'brain') assert.equal(out.stats.active, 1, '激活的 factKey 节点被点亮')
    if (mode === 'facts') assert.ok(out.stats.synapses >= 1, '同 key 的版本连成链')
  }
  // 空数据也不能画出 NaN 或空白：给提示字
  for (const mode of ['brain', 'memory', 'facts', 'world']) {
    const out = mapSvg({ ok: true, mode, nodes: [], lobes: [], clusters: [], edges: [] }, mode)
    assert.equal(out.empty, true, mode)
    assert.ok(!/NaN|undefined|Infinity/.test(out.svg), `${mode} 空库 SVG 干净`)
    assert.match(out.svg, /还没|空的/, `${mode} 空库有提示字`)
  }
  // 脏数据兜底：坐标/半径缺字段不产出 NaN
  const dirty = mapSvg({ mode: 'memory', clusters: [{ id: 'c', label: 'x', nodes: [{ id: 'n1', label: '坏节点' }] }], edges: [{ from: 'n1', to: 'nope' }, { from: 'n1', to: 'n1' }] }, 'memory')
  assert.ok(!/NaN|undefined|Infinity/.test(dirty.svg))
  assert.equal(dirty.stats.synapses, 0, '端点在表外的边与自己连自己的边都跳过')
})

test('控制台接口：空库四模式 + embedding 状态/保存校验 + 投影', async (t) => {
  const home = fresh(t)
  const base = await serve(t, home)
  for (const mode of ['brain', 'memory', 'facts', 'world']) {
    const { status, j } = await getJson(base, `/api/starmap?mode=${mode}`)
    assert.equal(status, 200)
    assert.equal(j.ok, true)
  }
  // embedding 状态：没装 Ollama 也能读（reachable=false），不抛错
  const s0 = await getJson(base, '/api/embedding/status')
  assert.equal(s0.status, 200)
  assert.equal(s0.j.ok, true)
  assert.equal(s0.j.config.model, 'qwen3-embedding:0.6b')
  assert.equal(typeof s0.j.ollama.reachable, 'boolean')
  assert.equal(s0.j.index.exists, false)
  // 指到一个连不上的地址：状态照样返回 200，reachable=false
  await fetch(base + '/api/embedding', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'http://127.0.0.1:1' }) })
  const s1 = await getJson(base, '/api/embedding/status')
  assert.equal(s1.j.ollama.reachable, false)
  assert.equal(s1.j.config.url, 'http://127.0.0.1:1')
  // 保存配置：非法地址拒绝；合法写入数据目录 config.json
  const bad = await fetch(base + '/api/embedding', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'not-a-url' }) })
  assert.equal(bad.status, 400)
  const ok = await fetch(base + '/api/embedding', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'http://127.0.0.1:1/', model: 'my-embed', timeoutMs: 2000 }) })
  assert.equal(ok.status, 200)
  const saved = await ok.json()
  assert.equal(saved.config.url, 'http://127.0.0.1:1')
  assert.equal(saved.config.model, 'my-embed')
  assert.equal(saved.config.timeoutMs, 2000)
  const disk = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))
  assert.equal(disk.embedding.model, 'my-embed')
  // 投影带 cue 的 POST 也正常
  const proj = await fetch(base + '/api/projection', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cue: '茶' }) })
  const pj = await proj.json()
  assert.equal(proj.status, 200)
  assert.equal(pj.ok, true)
  assert.match(pj.markdown, /记忆投影|投影|还没有/)
})
