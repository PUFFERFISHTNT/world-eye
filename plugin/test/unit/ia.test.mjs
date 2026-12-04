/**
 * test/unit/ia.test.mjs —— 控制台一级导航的合同（施工方案 §2.1「二十收五」）
 *
 * 跑：node --test test/unit/ia.test.mjs
 *
 * 钉住三件事，因为这三件事坏掉时页面不会报错、只会静默少一页：
 *   ① 二十个叶子每个恰好属于一个一级入口（漏放 = orphan，放两次 = duplicate）；
 *   ② 每个入口的默认页必须在它自己的 items 里（不然点组名会跳去别的组）；
 *   ③ app.js 不再自己列 VIEWS —— 导航模型只有 pages/ia.js 一份。
 *
 * 2026-11-24 主人：「重构整个网页要求简洁而且易于操控，不像现在这么乱、很多没用的东西堆在一起」。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const HERE = dirname(fileURLToPath(import.meta.url))
const CONSOLE = join(HERE, '..', '..', 'console')
const IA_PATH = join(CONSOLE, 'pages', 'ia.js')

/** 把 pages/ia.js 当老式脚本跑一遍，拿到它挂出来的 WE_IA（它本来就同时支持 node 和浏览器）。 */
function loadIA() {
  const src = readFileSync(IA_PATH, 'utf8')
  const win = {}
  vm.runInNewContext(src, { window: win, globalThis: win })
  assert.ok(win.WE_IA, 'pages/ia.js 没有挂出 window.WE_IA')
  return win.WE_IA
}

/** 从 ia.js 源码里数出 VIEWS 定义了哪些叶子（模板里没法直接读闭包内变量，按行解析最稳）。 */
function declaredViewIds() {
  const src = readFileSync(IA_PATH, 'utf8')
  const body = src.split('var VIEWS = {')[1].split('\n  }')[0]
  const ids = []
  for (const line of body.split('\n')) {
    const m = line.match(/^\s{4}([a-z][\w]*)\s*:\s*\{/)
    if (m) ids.push(m[1])
  }
  return ids
}

test('每个叶子恰好属于一个一级入口', () => {
  const IA = loadIA()
  const declared = declaredViewIds()
  /* 21 → 20：2026-11-25 22:2x「手机」并进「我的设备」（主人：「把手机和我的设备可以合在一起」），
     一页顶两页，总数不变才是对的（21 减 phone 加 devices）。数字跟着真页数走；
     哪天增减就改这一行，别让它悄悄放宽成「至少几条」。 */
  assert.equal(declared.length, 20, 'ia.js 的 VIEWS 应该是 20 条，现在是 ' + declared.length)

  const placed = IA.views.map((v) => v.id)
  assert.equal(new Set(placed).size, placed.length, '同一页被放进多个入口：' + placed.join(','))
  assert.deepEqual([...placed].sort(), [...declared].sort(), '有叶子没放进任何入口（orphan）')

  /* 重复引用（同一组里写两遍）不会让上面失败，这里单独查 */
  for (const g of IA.groups) {
    assert.equal(new Set(g.items).size, g.items.length, '入口「' + g.name + '」里有重复项')
  }
})

test('一级入口就是五个加设置，且顺序稳定', () => {
  const IA = loadIA()
  /* 注意：IA 来自 vm 里的另一个 realm，数组原型不同，比较前先摊回本进程的数组 */
  const ids = [...IA.groups.map((g) => g.id)]
  assert.deepEqual(ids, ['home', 'memory', 'tasks', 'devices', 'ability', 'setting'])
  assert.equal(IA.groups.filter((g) => !g.foot).length, 5, '一级入口应该正好五个（设置不算）')
  const feet = [...IA.groups.filter((g) => g.foot).map((g) => g.id)]
  assert.deepEqual(feet, ['setting'], '设置应该单独放在侧栏底部')
})

test('每个入口的默认页在它自己的 items 里，反查也一致', () => {
  const IA = loadIA()
  for (const g of IA.groups) {
    assert.ok(g.items.includes(g.def), '入口「' + g.name + '」的默认页 ' + g.def + ' 不在自己的 items 里')
    assert.equal(IA.defaultView(g.id), g.def)
    for (const id of g.items) {
      assert.equal(IA.groupOf(id).id, g.id, id + ' 反查到了错误的分组')
      assert.equal(IA.meta(id).id, id)
      assert.ok(IA.meta(id).name, id + ' 没有显示名')
    }
  }
  assert.equal(IA.groupOf('不存在的页面'), null)
  assert.equal(IA.meta('不存在的页面').name, '不存在的页面', '未知页面也要有个名字，别让页面渲染成 undefined')
})

test('小屋标成实验（主人 2026-11-24：小屋只作为实验性功能留在 Mac）', () => {
  const IA = loadIA()
  assert.equal(IA.meta('house').tag, '实验')
})

test('app.js 不再自己列 VIEWS —— 导航模型只有 pages/ia.js 一份', () => {
  const app = readFileSync(join(CONSOLE, 'app.js'), 'utf8')
  assert.ok(!/const VIEWS = \[\s*\n\s*\{\s*id:/.test(app), 'app.js 里还留着一份手写的 VIEWS 列表')
  assert.ok(/WE_IA/.test(app), 'app.js 没有读 window.WE_IA')
  const html = readFileSync(join(CONSOLE, 'index.html'), 'utf8')
  assert.ok(/pages\/ia\.js/.test(html), 'index.html 没有加载 pages/ia.js')
  const iaAt = html.indexOf('pages/ia.js')
  const appAt = html.indexOf('/app.js')
  assert.ok(iaAt >= 0 && appAt > iaAt, 'pages/ia.js 必须在 app.js 之前加载（app.js 启动时就要用）')
})
