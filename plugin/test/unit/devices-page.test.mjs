/**
 * test/unit/devices-page.test.mjs —— 「我的设备」页的按钮合同（P1，2026-11-25）
 *
 * 页面本身在浏览器里跑，这里只验它**决定按钮能不能按**的那一段：
 *   · 服务端说哪条动作 enabled，页面就不能再写死 disabled；
 *   · 不能按的必须带一句失败态文案（title），别让人按了没反应；
 *   · 名字是用户可改的，必须转义，不能把 HTML 塞进来；
 *   · 跑一句那块是隐藏的输入框 + 输出框，点了才展开（不重绘整页）。
 *
 * 跑：node --test test/unit/devices-page.test.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import vm from 'node:vm'

const HERE = dirname(fileURLToPath(import.meta.url))
const PAGE_PATH = join(HERE, '..', '..', 'console', 'pages', 'devices.js')

function loadPage() {
  const src = readFileSync(PAGE_PATH, 'utf8')
  const win = {}
  vm.runInNewContext(src, { window: win, globalThis: win, document: undefined, fetch: undefined, setTimeout: () => {} })
  assert.ok(win.WE_DEVICES, 'pages/devices.js 没有挂出 window.WE_DEVICES')
  return win.WE_DEVICES
}

const base = {
  key: 'k'.repeat(24), name: 'Mac', platformText: 'macOS', status: 'unknown', online: null,
  lastSeenText: '3 小时前', evidence: [], channel: 'lan', channelText: '局域网',
  actions: [
    { id: 'probe', label: '探测', enabled: true, reason: '', hint: 'LAN ping，3 秒超时' },
    { id: 'run', label: '跑一句', enabled: true, reason: '', hint: '走局域网直连' },
    { id: 'rename', label: '改名', enabled: true, reason: '', hint: '只改我们这边的显示名' },
  ],
}

const attrs = (html, act) => {
  // 抓 data-act="xxx" 那个 button 的开标签，看清 disabled 与 title。
  const re = new RegExp('<button[^>]*data-act="' + act + '"[^>]*>')
  return html.match(re)?.[0] || ''
}

test('服务端放开的动作，页面上不能再 disabled', () => {
  const { card } = loadPage()
  const html = card(base)
  for (const act of ['probe', 'run', 'rename']) {
    assert.ok(attrs(html, act), act + ' 按钮没画出来')
    assert.doesNotMatch(attrs(html, act), /disabled/, act + ' 明明 enabled 却写着 disabled')
  }
  assert.match(attrs(html, 'probe'), /title="LAN ping，3 秒超时"/, '可用时给的是提示，不是拒绝理由')
})

test('不能按的动作要带失败态文案；原因写在 title 里', () => {
  const { card } = loadPage()
  const html = card({
    ...base,
    channel: 'self', channelText: '本机',
    actions: [
      { id: 'probe', label: '探测', enabled: true, reason: '', hint: '看本机进程' },
      { id: 'run', label: '跑一句', enabled: false, reason: '本机：话直接在这儿说', hint: '' },
      { id: 'rename', label: '改名', enabled: true, reason: '', hint: '只改我们这边的显示名' },
    ],
  })
  assert.match(attrs(html, 'run'), /disabled/)
  assert.match(attrs(html, 'run'), /title="本机：话直接在这儿说"/)
  assert.doesNotMatch(attrs(html, 'probe'), /disabled/)
})

test('没有动作字段的旧投影不至于画成能按的按钮', () => {
  const { card } = loadPage()
  const html = card({ ...base, actions: undefined })
  for (const act of ['probe', 'run']) assert.match(attrs(html, act), /disabled/)
  assert.match(attrs(html, 'rename'), /disabled/, '没明确开启的都不当成可用')
})

test('名字/证据里的 HTML 一律转义；用户改过的名字标一下', () => {
  const { card, esc } = loadPage()
  const html = card({
    ...base,
    name: '<img src=x onerror=alert(1)>',
    alias: true,
    evidence: [{ source: 'lan', atText: '<b>x</b>', detail: '<script>bad()</script>' }],
  })
  assert.doesNotMatch(html, /<img src=x/)
  assert.doesNotMatch(html, /<script>bad/)
  assert.match(html, /&lt;img src=x/)
  assert.match(html, /改过名/, '改过名的设备要看得出来')
  assert.equal(esc('"<>&\''), '&quot;&lt;&gt;&amp;&#39;')
})

test('三态与通道文案：在线/离线/未知，本机/局域网/SSH', () => {
  const { card, statusOf } = loadPage()
  assert.equal(statusOf({ online: true }), 'online')
  assert.equal(statusOf({ online: false }), 'offline')
  assert.equal(statusOf({ status: 'unknown' }), 'unknown')
  assert.equal(statusOf({}), 'unknown')
  const html = card({ ...base, channel: 'ssh', channelText: 'SSH', status: 'online', online: true })
  assert.match(html, />在线</)
  assert.match(html, /· SSH/)
})

test('跑一句是隐藏的输入框 + 输出框，点了才展开', () => {
  const { card } = loadPage()
  const html = card(base)
  assert.match(html, /data-role="run"[^>]*hidden/, '输入框默认收起')
  assert.match(html, /class="dv-prompt"/)
  assert.match(html, /class="dv-out"/, '要有一个持续贴输出的框')
  assert.match(html, /data-act="run-go"/)
  assert.match(html, /data-act="run-close"/)
})

test('本机/LAN 有「画面」入口：预加载图 + 打字 + 按键 + 命令行；SSH 和台账设备不给', () => {
  const { card } = loadPage()
  for (const channel of ['self', 'lan']) {
    const html = card({ ...base, channel })
    assert.match(attrs(html, 'screen'), /data-act="screen"/, channel + ' 应该有画面按钮')
    assert.match(html, /class="dv-shot"/, '要有画面图')
    assert.match(html, /data-act="screen-type"/)
    assert.match(html, /data-act="screen-key"/)
    assert.match(html, /data-act="screen-exec"/, '命令行入口')
  }
  for (const channel of ['ssh', '']) {
    const html = card({ ...base, channel })
    assert.doesNotMatch(html, /data-act="screen"/, channel + ' 不该给画面按钮')
    assert.doesNotMatch(html, /class="dv-shot"/)
  }
})

/* ───────── 手机走 adb 的画面区（2026-11-26 00:5x） ───────── */

test('adb 通道的手机也摆画面框，并写清「按唯一一台自动对上」', () => {
  const { screenBox } = loadPage()
  const html = screenBox({ key: 'p'.repeat(24), name: 'NOH_AN01', channel: 'adb', adbAuto: true })
  assert.match(html, /data-role="screen"/, 'adb 设备必须有画面框')
  assert.match(html, /adb 直连/, '要说明画面是从 adb 来的')
  assert.match(html, /自动对上/, '自动匹配的那台要说出来，别让人以为是显式绑的')
  assert.match(html, /data-act="screen-exec"/, '命令行输入也要有')
  const explicit = screenBox({ key: 'p'.repeat(24), name: 'NOH_AN01', channel: 'adb', adbAuto: false })
  assert.doesNotMatch(explicit, /自动对上/)
})

test('不可看的通道（SSH）不摆画面框；老手机没报 screen 能力也不摆死按钮', () => {
  const { screenBox } = loadPage()
  assert.equal(screenBox({ key: 'v'.repeat(24), channel: 'ssh' }), '')
  assert.equal(screenBox({ key: 'o'.repeat(24), channel: 'lan', canScreen: false }), '')
  assert.match(screenBox({ key: 'n'.repeat(24), channel: 'lan', canScreen: true }), /局域网直连/)
})
