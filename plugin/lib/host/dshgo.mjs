/**
 * dsh-go 原生界面（package.json 的 "dshGo" 清单）的宿主半侧。
 * ============================================================================
 * 清单在 package.json：输入框上方的「汐」胶囊 + 「她记得什么」胶囊、状态条，
 * 和三个面板（她记得什么 / 设备 / 任务）。这里只给视图、数据和点按处理，
 * 画由 DSH GO 的桥接（dsh-go-bridge）和 App 做。
 *
 * 没有桥接的宿主（桌面 DSH 网页版）里 `ctx.inject(['dshGo'], …)` 的回调不执行，
 * 插件照旧跑它的网页界面（client.js / 控制台），两边互不影响。
 *
 * 数据只读本机 world-eye 家（world.root），不另造一套口径：
 *   她记得什么 —— memory/projection.md（醒来读的那一屏）+ 共享记忆的公开摘要（最近 12 条）
 *   设备       —— collectDevices()（和控制台 /api/devices 同一份）
 *   任务       —— 设备派活：dispatch.sqlite 的 list() + tasks/*.json 旧队列
 *
 * 规格：docs/design/native-plugins-protocol.md、docs/plugins/slots.md（DSH GO 仓库 sdk/examples）。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { agoText, collectDevices } from '../devices.mjs'
import { sharedMemoryTarget } from '../../kernel/memory-target.mjs'
import { readMemoryRemoteBinding, readRemoteMemoryView } from './memory-remote.mjs'
import { taskAuthority } from '../collab-authority.mjs'
import { pullPairedAll, readPairMemoryCache } from './persona-pull.mjs'
import { readPersonaPackState } from './persona-pack.mjs'
import { readDoorRelayConfig, relayFetch, relaySend, relayClock, relayGetSettings, relaySetSettings } from '../door-relay.mjs'

const RECENT = 12
const PROJECTION_MAX = 1800

/** 单行字段裁字（换行压成空格）。 */
const clip = (value, max) => [...String(value ?? '').replace(/\s+/g, ' ').trim()].slice(0, max).join('')
/** 多行文本只裁长度，不动段落。 */
const clipText = (value, max) => [...String(value ?? '').trim()].slice(0, max).join('')

const WORDS = {
  zh: {
    memory: '她记得什么', devices: '设备', tasks: '任务', door: '门房',
    doorHint: '走我们自己的 VPS 中继（不经过飞书）',
    doorState: '中继', doorCount: '消息', doorEmpty: '还没有消息',
    doorUnconfigured: '还没配中继：world-eye/state/door-relay.json 里写 url 和 token',
    doorUnconfiguredShort: '还没配中继',
    doorOffline: (err) => `中继连不上：${err}`,
    doorOnline: (seq) => `已连上 · 水位 ${seq}`,
    doorYou: '我', doorMe: '汐',
    doorDraftLabel: '说一句', doorDraftPlaceholder: '打一句话给门房…', doorSend: '发送',
    doorEmptyDraft: '先写一句再发', doorSending: '发送中', doorSent: '已发出', doorSendFailed: '没发出去（看网络或中继）',
    doorRefresh: '刷新',
    doorRelayMode: '回话走哪',
    doorRelayBoth: '飞书 + 中继', doorRelayBothDesc: '门房回话照旧发飞书，也镜像到中继',
    doorRelayOnly: '只走中继', doorRelayOnlyDesc: '门房回话只发中继，不发飞书',
    doorSaving: '保存中', doorSaveFailed: '没保存上（看网络或中继）',
    doorSavedOn: '只走中继：开', doorSavedOff: '只走中继：关',
    recent: '最近记下的', recentCount: '最近记下的', updated: '投影更新',
    noProjection: '她还没写过记忆投影（memory/projection.md 还没有）。',
    refresh: '刷新', copy: '复制投影', copied: '投影已复制',
    noSession: '先打开一个对话再点', personaUnavailable: '这个宿主没接人格开关', personaFailed: '人格开关没切成',
    personaOn: (label) => `${label} 已开`, personaOff: (label) => `${label} 已关`,
    on: '开', off: '关',
    online: '在线', unknown: '未确认', deviceTotal: '设备', deviceOnline: '在线', thisMachine: '本机',
    deviceLine: (online, total) => `设备 ${online}/${total} 在线`,
    sourceMac: (seq) => `共享记忆：Mac · 水位 ${seq}`,
    sourceLocal: '共享记忆：本机',
    sourceUnpaired: '共享记忆：未配对',
    personaPulled: (version, fingerprint) => `人格包 ${version} · ${fingerprint}`,
    personaNone: '人格包：还没拉过',
    sync: '从 Mac 同步', synced: '已同步', syncFailed: '同步没成',
    syncUnpaired: '这台设备还没配对 Mac 的共享记忆',
    taskTotal: '派出去的', noTasks: '还没有派出去的任务',
    kinds: { insight: '想明白的', note: '记住的', question: '还没想通', correction: '更正', preference: '喜好', world: '世界' },
    status: { queued: '排队', pending: '排队', running: '在跑', claimed: '在跑', done: '完成', failed: '失败', cancelled: '取消', canceled: '取消', 'awaiting-review': '待审', 'outcome-unknown': '结果不明', unknown: '未知' },
  },
  en: {
    memory: 'What she remembers', devices: 'Devices', tasks: 'Tasks', door: 'Door',
    doorHint: 'Via our own VPS relay (not Feishu)',
    doorState: 'Relay', doorCount: 'Messages', doorEmpty: 'No messages yet',
    doorUnconfigured: 'Relay not configured: set url and token in world-eye/state/door-relay.json',
    doorUnconfiguredShort: 'Relay not configured',
    doorOffline: (err) => `Relay unreachable: ${err}`,
    doorOnline: (seq) => `Connected · seq ${seq}`,
    doorYou: 'Me', doorMe: 'Xi',
    doorDraftLabel: 'Say something', doorDraftPlaceholder: 'Type a message to the door…', doorSend: 'Send',
    doorEmptyDraft: 'Write something first', doorSending: 'Sending', doorSent: 'Sent', doorSendFailed: 'Not sent (check network or relay)',
    doorRefresh: 'Refresh',
    doorRelayMode: 'Reply via',
    doorRelayBoth: 'Feishu + relay', doorRelayBothDesc: 'Door replies go to Feishu and mirror to the relay',
    doorRelayOnly: 'Relay only', doorRelayOnlyDesc: 'Door replies go to the relay only, never Feishu',
    doorSaving: 'Saving', doorSaveFailed: 'Not saved (check network or relay)',
    doorSavedOn: 'Relay only: on', doorSavedOff: 'Relay only: off',
    recent: 'Recent', recentCount: 'Recent', updated: 'Updated',
    noProjection: 'She has not written a memory projection yet.',
    refresh: 'Refresh', copy: 'Copy projection', copied: 'Projection copied',
    noSession: 'Open a chat first', personaUnavailable: 'This host has no persona switch', personaFailed: 'Persona switch failed',
    personaOn: (label) => `${label} on`, personaOff: (label) => `${label} off`,
    on: 'on', off: 'off',
    online: 'online', unknown: 'unknown', deviceTotal: 'Devices', deviceOnline: 'Online', thisMachine: 'this machine',
    deviceLine: (online, total) => `${online}/${total} devices online`,
    sourceMac: (seq) => `Shared memory: Mac · seq ${seq}`,
    sourceLocal: 'Shared memory: this machine',
    sourceUnpaired: 'Shared memory: not paired',
    personaPulled: (version, fingerprint) => `Persona pack ${version} · ${fingerprint}`,
    personaNone: 'Persona pack: not pulled yet',
    sync: 'Sync from Mac', synced: 'Synced', syncFailed: 'Sync failed',
    syncUnpaired: 'This device is not paired with the Mac shared memory',
    taskTotal: 'Dispatched', noTasks: 'No dispatched tasks yet',
    kinds: { insight: 'insight', note: 'note', question: 'question', correction: 'correction', preference: 'preference', world: 'world' },
    status: { queued: 'queued', pending: 'queued', running: 'running', claimed: 'running', done: 'done', failed: 'failed', cancelled: 'cancelled', canceled: 'cancelled', 'awaiting-review': 'awaiting review', 'outcome-unknown': 'outcome unknown', unknown: 'unknown' },
  },
}

/** zh unless the app's locale says otherwise. */
export function words(locale) {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('en') ? WORDS.en : WORDS.zh
}

/* ─────────────── 她记得什么 ─────────────── */

/** 投影文件开头的 `<!-- 记忆投影 · … -->` 是给机器看的时间戳，屏幕上去掉（App 同一个做法）。 */
export function stripHtmlComments(raw) {
  return String(raw ?? '')
    .split('\n')
    .filter((line) => !/^\s*<!--[\s\S]*?-->\s*$/.test(line))
    .join('\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 投影是 markdown，面板的 text 组件只认段落 / 粗体 / 行内代码，标题井号去掉。 */
export function plainProjection(text) {
  return String(text ?? '')
    .split('\n')
    .map((line) => line.replace(/^#{1,6}\s*/, ''))
    .join('\n')
    .trim()
}

export function readProjection(root) {
  try {
    const file = join(root, 'memory', 'projection.md')
    return { text: stripHtmlComments(readFileSync(file, 'utf8')), mtime: Math.round(statSync(file).mtimeMs) }
  } catch {
    return { text: '', mtime: 0 }
  }
}

/** 最近记下的几条（公开摘要）：共享记忆走 v2 的公开视图，旧库退回 world.recall。 */
export async function recentMemories({ root, world, limit = RECENT }) {
  const target = sharedMemoryTarget(root)
  if (target?.mode === 'remote') {
    try {
      const view = await readRemoteMemoryView(target.file)
      return (view.records || []).slice(0, limit)
    } catch {
      /* 拉不到（离线/撤权）就退回上次同步的快照，不当场空白。 */
      const cached = readPairMemoryCache(root)
      return (cached?.records || []).slice(0, limit)
    }
  }
  try {
    const page = world.recall('', { limit })
    return (page?.records || []).slice(0, limit)
  } catch {
    return []
  }
}

/** 共享记忆的来源：本机 / 配对 Mac（带上次拉到的水位）/ 未配对。 */
export function memorySourceData(root) {
  const target = sharedMemoryTarget(root)
  if (!target || target.mode !== 'remote') return { kind: 'local', seq: 0, pulledAt: '' }
  let binding
  try { binding = readMemoryRemoteBinding(target.file) } catch { return { kind: 'unpaired', seq: 0, pulledAt: '' } }
  if (!binding.paired) return { kind: 'local', seq: 0, pulledAt: '' }
  const cache = readPairMemoryCache(root)
  return { kind: 'paired', seq: Number(cache?.cursor?.seq) || 0, pulledAt: cache?.pulledAt || '' }
}

/** 面板上两行字：共享记忆来源 + 本机已拉到的人格包版本。 */
export function memorySourceLines(root, locale) {
  const w = words(locale)
  const source = memorySourceData(root)
  const line = source.kind === 'paired' ? w.sourceMac(source.seq)
    : source.kind === 'unpaired' ? w.sourceUnpaired : w.sourceLocal
  const state = readPersonaPackState(root)
  const persona = state
    ? w.personaPulled(stamp(Date.parse(state.version)), String(state.fingerprint).slice(0, 8))
    : w.personaNone
  return { source: line, persona }
}

const pad = (n) => String(n).padStart(2, '0')

export function stamp(ms) {
  if (!ms) return '—'
  const d = new Date(ms)
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function dayText(ts) {
  const d = new Date(String(ts ?? ''))
  if (Number.isNaN(d.getTime())) return ''
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export async function memoryData({ root, world, locale }) {
  const w = words(locale)
  const proj = readProjection(root)
  const recent = await recentMemories({ root, world })
  const text = clipText(plainProjection(proj.text), PROJECTION_MAX)
  return {
    projection: text || w.noProjection,
    generated: stamp(proj.mtime),
    recentCount: String(recent.length),
    ...memorySourceLines(root, locale),
    recent: recent.map((row) => ({
      title: clip(row.gist, 80),
      subtitle: `${w.kinds[row.kind] || row.kind || ''} · ${dayText(row.ts)}`.replace(/^ · /, ''),
      icon: 'note',
    })),
  }
}

export function memoryView(locale) {
  const w = words(locale)
  return {
    type: 'stack',
    children: [
      {
        type: 'row',
        children: [
          { type: 'metric', label: w.recentCount, value: { $: 'data.recentCount' } },
          { type: 'metric', label: w.updated, value: { $: 'data.generated' } },
        ],
      },
      { type: 'text', text: { $: 'data.source' }, tone: 'muted' },
      { type: 'text', text: { $: 'data.persona' }, tone: 'muted' },
      { type: 'text', text: { $: 'data.projection' } },
      { type: 'text', text: w.recent, tone: 'muted' },
      { type: 'list', items: { $: 'data.recent' } },
      {
        type: 'actions',
        items: [
          { label: w.refresh, icon: 'refresh', action: 'refresh' },
          { label: w.sync, icon: 'download', action: 'sync' },
          { label: w.copy, icon: 'copy', action: 'copy' },
        ],
      },
    ],
  }
}

/* ─────────────── 设备 ─────────────── */

export function devicesData(root, locale) {
  const w = words(locale)
  let table
  try { table = collectDevices(root, { now: Date.now() }) } catch { table = { devices: [], counts: {} } }
  const devices = (table.devices || []).map((d) => {
    const where = d.channel === 'self' ? w.thisMachine : d.channel === 'ssh' ? 'SSH' : d.channel === 'lan' ? 'LAN' : ''
    return {
      title: clip(d.name, 40),
      subtitle: [d.platform || '', where, d.lastSeenText || ''].filter(Boolean).join(' · '),
      trailing: d.online === true ? w.online : w.unknown,
      tone: d.online === true ? 'good' : 'muted',
      icon: d.channel === 'self' ? 'computer' : d.channel === 'ssh' ? 'server' : 'cloud',
    }
  })
  return {
    total: String(table.counts?.total ?? devices.length),
    online: String(table.counts?.online ?? 0),
    devices,
  }
}

export function devicesView(locale) {
  const w = words(locale)
  return {
    type: 'stack',
    children: [
      {
        type: 'row',
        children: [
          { type: 'metric', label: w.deviceTotal, value: { $: 'data.total' } },
          { type: 'metric', label: w.deviceOnline, value: { $: 'data.online' } },
        ],
      },
      { type: 'list', items: { $: 'data.devices' } },
      { type: 'actions', items: [{ label: w.refresh, icon: 'refresh', action: 'refresh' }] },
    ],
  }
}

/* ─────────────── 任务 ─────────────── */

/** 设备派活的两张台账：dispatch.sqlite（新）与 tasks/*.json（旧队列）。 */
export function meshTaskRows(root, now = Date.now()) {
  const rows = []
  let authority = null
  try { authority = taskAuthority(root) } catch { authority = null }
  if (authority && typeof authority.list === 'function') {
    try {
      for (const t of authority.list()) {
        rows.push({
          id: String(t.taskId || ''),
          title: String(t.prompt || t.taskId || ''),
          target: String(t.targetNodeId || ''),
          status: String(t.status || ''),
          updatedAt: Number(t.updatedAt) || 0,
        })
      }
    } catch { /* 一张表读坏了不挡另一张 */ }
  }
  try {
    const dir = join(root, 'tasks')
    for (const name of readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
      try {
        const raw = JSON.parse(readFileSync(join(dir, name), 'utf8'))
        if (!raw || typeof raw !== 'object') continue
        rows.push({
          id: String(raw.id || name.replace(/\.json$/, '')),
          title: String(raw.title || raw.detail || raw.id || name),
          target: String(raw.target || raw.claimedBy || ''),
          status: String(raw.status || '').toLowerCase(),
          updatedAt: Date.parse(raw.updatedAt || raw.doneAt || raw.claimedAt || raw.createdAt || '') || 0,
        })
      } catch { /* 坏文件跳过 */ }
    }
  } catch { /* 没有 tasks 目录 */ }
  return rows.sort((a, b) => b.updatedAt - a.updatedAt)
}

export function tasksData(root, locale) {
  const w = words(locale)
  const rows = meshTaskRows(root)
  return {
    total: String(rows.length),
    tasks: rows.slice(0, 20).map((t) => ({
      title: clip(t.title || t.id, 60),
      subtitle: `${t.target || '—'} · ${w.status[t.status] || t.status || w.status.unknown}`,
      trailing: t.updatedAt ? agoText(t.updatedAt) : '',
      icon: 'list',
    })),
  }
}

export function tasksView(locale) {
  const w = words(locale)
  return {
    type: 'stack',
    children: [
      { type: 'row', children: [{ type: 'metric', label: w.taskTotal, value: { $: 'data.total' } }] },
      { type: 'list', items: { $: 'data.tasks' } },
      { type: 'actions', items: [{ label: w.refresh, icon: 'refresh', action: 'refresh' }] },
    ],
  }
}

/* ─────────────── 状态条 ─────────────── */

/** 输入框上方那一行（≤ 24 字）：`汐 开 · 设备 2/4 在线`。 */
export function stripData({ root, sessionPersona, sessionId, locale }) {
  const w = words(locale)
  let persona = ''
  if (typeof sessionPersona === 'function' && typeof sessionId === 'string' && sessionId) {
    try {
      const p = sessionPersona(sessionId)
      if (p && p.status === 200 && typeof p.on === 'boolean') persona = `${p.label || '汐'} ${p.on ? w.on : w.off}`
    } catch { /* 读不到人格开关就只报设备 */ }
  }
  let online = 0
  let total = 0
  try {
    const counts = collectDevices(root, { now: Date.now() }).counts || {}
    online = Number(counts.online) || 0
    total = Number(counts.total) || 0
  } catch { /* 设备表读不到就只报人格 */ }
  const tail = total > 0 ? w.deviceLine(online, total) : ''
  return { text: [...[persona, tail].filter(Boolean).join(' · ')].slice(0, 24).join(''), icon: 'sparkle' }
}

/* ─────────────── 门房对话（VPS 中继） ─────────────── */

const DOOR_ROWS = 20
const DOOR_POLL_MS = 4000

/** 门房面板的视图（v2：能输入、能提交）。老 App 没有 textField/form 就退回只读 v1。 */
export function doorView(locale, caps = {}) {
  const w = words(locale)
  const hasInput = Array.isArray(caps?.components) && caps.components.includes('textField') && caps.components.includes('form')
  if (!hasInput) {
    return {
      v: 1, type: 'stack', title: w.door, children: [
        { type: 'text', text: w.doorHint },
        { type: 'list', items: { $: 'data.messages' } },
        { type: 'actions', items: [{ label: w.doorRefresh, icon: 'refresh', action: 'refresh' }] },
      ],
    }
  }
  return {
    v: 2,
    type: 'stack',
    title: w.door,
    children: [
      { type: 'text', text: w.doorHint, tone: 'muted' },
      { type: 'keyValue', items: [[w.doorState, { $: 'data.state' }], [w.doorCount, { $: 'data.count' }]] },
      /* 2026-12-25 04:0x：手机面板的「只走中继」开关（写中继 /v1/settings，Mac 门房值守对上来）。 */
      {
        type: 'options', id: 'setRelayOnly', selected: { $: 'data.relayOnly' },
        options: [
          { label: w.doorRelayBoth, description: w.doorRelayBothDesc, value: 'off' },
          { label: w.doorRelayOnly, description: w.doorRelayOnlyDesc, value: 'on' },
        ],
      },
      { type: 'list', items: { $: 'data.messages' } },
      {
        type: 'form', submit: 'send', submitLabel: w.doorSend,
        children: [
          { type: 'textField', label: w.doorDraftLabel, bind: 'data.draft', placeholder: w.doorDraftPlaceholder, multiline: true, maxLines: 4, maxLength: 1000 },
        ],
      },
      { type: 'actions', items: [{ label: w.doorRefresh, icon: 'refresh', action: 'refresh' }] },
    ],
  }
}

/**
 * 门房面板的数据：读中继的最后 20 条消息（owner = 主人，door = 门房）。
 * 不带 `draft`：用户正在输入时不能被 4 秒一次的推送盖掉。
 */
export async function doorData({ root, locale, fetchImpl } = {}) {
  const w = words(locale)
  const conf = readDoorRelayConfig(root)
  if (!conf) return { state: w.doorUnconfigured, count: '0', messages: [], relayOnly: 'off' }
  const [r, s] = await Promise.all([
    relayFetch(conf, { tail: DOOR_ROWS }, { fetchImpl }),
    relayGetSettings(conf, { fetchImpl }).catch(() => ({ ok: false })),
  ])
  const relayOnly = s?.ok && s.settings?.relayOnly === true ? 'on' : 'off'
  if (!r.ok) return { state: w.doorOffline(r.error || 'http'), count: '0', messages: [], relayOnly }
  const rows = (r.messages || []).map((m) => ({
    title: clip(m.text, 160),
    subtitle: `${m.from === 'owner' ? w.doorYou : w.doorMe} · ${relayClock(m.at, locale)}`,
    trailing: '',
  }))
  return { state: w.doorOnline(r.lastSeq), count: String(rows.length), messages: rows, relayOnly }
}

/* ─────────────── 挂上桥接 ─────────────── */

/**
 * 在 DSH GO 的桥接里注册胶囊、状态条和三个面板。
 * @param {{ ctx: object, world: { root: string }, sessionPersona?: Function, say?: Function }} deps
 */
export function attachDshGo({ ctx, world, sessionPersona, say = () => {} }) {
  if (typeof ctx?.inject !== 'function') return false
  try {
    ctx.inject(['dshGo'], (sctx) => {
      const dshGo = sctx.dshGo
      if (!dshGo) return
      const root = world.root

      /* 输入框上方「汐」胶囊：点一下把本会话的人格开关翻过来（/api/world-eye/persona 同一个口）。 */
      dshGo.on('xi', (scope, event) => {
        const w = words(event?.locale)
        const id = scope?.sessionId
        if (typeof id !== 'string' || !id) return { toast: w.noSession }
        try {
          const cur = sessionPersona?.(id)
          if (!cur || cur.status !== 200 || typeof cur.on !== 'boolean') return { toast: w.personaUnavailable }
          const next = sessionPersona(id, !cur.on)
          if (!next || next.status !== 200) return { toast: w.personaFailed }
          const label = next.label || '汐'
          return { toast: next.on ? w.personaOn(label) : w.personaOff(label) }
        } catch {
          return { toast: w.personaFailed }
        }
      })

      const feed = (load, periodMs = 30_000) => (scope, emit, caps) => {
        let stopped = false
        const push = () => {
          if (stopped) return
          try { emit(load(scope, caps)) } catch { /* 一次推失败下一次再来 */ }
        }
        push()
        const timer = setInterval(push, periodMs)
        timer.unref?.()
        return () => { stopped = true; clearInterval(timer) }
      }

      /* 她记得什么：投影原文 + 最近记下的。 */
      dshGo.panel('memory', {
        view: (scope, caps) => memoryView(caps?.locale),
        data: (scope, emit, caps) => {
          let stopped = false
          const load = async () => {
            try {
              const data = await memoryData({ root, world, locale: caps?.locale })
              if (!stopped) emit(data)
            } catch { /* 读失败不推 */ }
          }
          void load()
          const timer = setInterval(() => { void load() }, 30_000)
          timer.unref?.()
          return () => { stopped = true; clearInterval(timer) }
        },
        actions: {
          refresh: () => ({ refresh: true }),
          /* 路 B：配对 Mac 的设备，从 Mac 拉一次人格包 + 记忆快照（写本机 root）。 */
          sync: async (scope, event) => {
            const w = words(event?.locale)
            const target = sharedMemoryTarget(root)
            if (!target || target.mode !== 'remote') return { toast: w.syncUnpaired }
            try {
              const binding = readMemoryRemoteBinding(target.file)
              if (!binding.paired) return { toast: w.syncUnpaired }
              await pullPairedAll({ root, bindingFile: target.file })
              return [{ refresh: true }, { toast: w.synced }]
            } catch {
              return { toast: w.syncFailed }
            }
          },
          copy: (scope, event) => {
            const w = words(event?.locale)
            const text = plainProjection(readProjection(root).text)
            if (!text) return { toast: w.noProjection }
            return [{ copy: text }, { toast: w.copied }]
          },
        },
      })

      dshGo.panel('devices', {
        view: (scope, caps) => devicesView(caps?.locale),
        data: feed((scope, caps) => devicesData(root, caps?.locale)),
        actions: { refresh: () => ({ refresh: true }) },
      })

      dshGo.panel('tasks', {
        view: (scope, caps) => tasksView(caps?.locale),
        data: feed((scope, caps) => tasksData(root, caps?.locale)),
        actions: { refresh: () => ({ refresh: true }) },
      })

      /* 门房对话（2026-12-25）：手机面板 ↔ VPS 中继 ↔ Mac 门房值守，不经过飞书。
         发消息是联网动作，超过 3 秒窗口 —— 用延后效果（pending + result）。 */
      dshGo.panel('door', {
        view: (scope, caps) => doorView(caps?.locale, caps),
        data: (scope, emit, caps) => {
          let stopped = false
          const load = async () => {
            try {
              const data = await doorData({ root, locale: caps?.locale })
              if (!stopped) emit(data)
            } catch { /* 一次读失败，下次轮询再来 */ }
          }
          void load()
          const timer = setInterval(() => { void load() }, DOOR_POLL_MS)
          timer.unref?.()
          return () => { stopped = true; clearInterval(timer) }
        },
        actions: {
          refresh: () => ({ refresh: true }),
          send: (scope, event) => {
            const w = words(event?.locale)
            const values = event?.value?.values || {}
            const text = String(values['data.draft'] ?? '').trim()
            if (!text) return { toast: w.doorEmptyDraft }
            const conf = readDoorRelayConfig(root)
            if (!conf) return { toast: w.doorUnconfiguredShort }
            return {
              pending: { label: w.doorSending, timeoutMs: 20000 },
              result: async () => {
                const r = await relaySend(conf, { from: 'owner', text })
                if (!r.ok) return { toast: w.doorSendFailed }
                return [{ patch: { draft: '' } }, { toast: w.doorSent }]
              },
            }
          },
          /* 2026-12-25 04:0x：面板上点「飞书 + 中继 / 只走中继」→ 写中继 settings；
             Mac 门房值守下一次收消息前会把它落到 config.json 的 door.relayOnly。 */
          setRelayOnly: (scope, event) => {
            const w = words(event?.locale)
            const raw = event?.value?.value
            const on = raw === 'on' || raw === true
            const conf = readDoorRelayConfig(root)
            if (!conf) return { toast: w.doorUnconfiguredShort }
            return {
              pending: { label: w.doorSaving, timeoutMs: 15000 },
              result: async () => {
                const r = await relaySetSettings(conf, { relayOnly: on })
                if (!r.ok) return { toast: w.doorSaveFailed }
                /* 延后结果只允许 insert / copy / toast / patch（协议 §4.7）：refresh 会被桥拒掉并记 violation。 */
                return [{ patch: { relayOnly: on ? 'on' : 'off' } }, { toast: on ? w.doorSavedOn : w.doorSavedOff }]
              },
            }
          },
        },
      })

      dshGo.strip('world-eye-strip', feed((scope, caps) => stripData({
        root, sessionPersona, sessionId: scope?.sessionId, locale: caps?.locale,
      })))
    })
    return true
  } catch (error) {
    say(`dshGo 原生界面没挂上：${error?.message || error}`)
    return false
  }
}
