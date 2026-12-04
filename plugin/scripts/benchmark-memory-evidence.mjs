#!/usr/bin/env node
// Synthetic anecdotes only. No real history, credentials, providers, or network.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createWorld } from '../lib/core.mjs'
import { LEGACY_HOT_PATH, legacyBlobOid, readLegacyBaseline } from '../kernel/hub/legacy-memory.mjs'
import { createEvidenceRecall } from '../kernel/hub/recall-evidence.mjs'

const notes = [
  ['call-old', '石榴例会原定周三上午', '约在周三 09:10，由林岚主持。', { factKey: '石榴.时间', ts: '2026-06-22T09:00:00Z' }],
  ['call-new', '石榴例会调整为周四下午', '线上会议从周三换到周四 15:20，主持人还是林岚。', { factKey: '石榴.时间', supersedes: 'call-old', kind: 'correction' }],
  ['signup', '石榴开放报名起止', '报名周一 10:00 开放，不是例会时间。', {}],
  ['ticket', '苔藓展览购票', '购买 2 张儿童票，不买全票。取票口设在东南厅二号柜台。', {}],
  ['light', '苔藓展览灯光方案', '灯光用蓝绿配色，东南厅试过三次。', {}],
  ['blue-door', '蓝门搬家待办', '先向陈姨还折叠梯，然后在回收日前贴黄色标签；梯子尚未还。', {}],
  ['blue-gallery', '蓝门摄影集', '星期六要给摄影集选封面，和搬家无关。', {}],
  ['sound', '冰塔音箱与音乐设定', '音箱不许开低频增强。播放音量调到 27。', {}],
  ['aquarium', '海星灯的水族箱设置', '光周期七小时，07:30 起灯，备用控制器叫 lum-7。', {}],
  ['fall', '秋祭寄信地址', '枫叶路口的北边邮局，窗口纸号 JH-27。', {}],
  ['fold', '秋祭事项整理摘要', '去邮局。', { consolidation: 'dream', supersedes: 'fall' }],
  ['owner', '纸鸢医务室复诊记录', '复诊在十二号早晨，参考号 MK-407。', { visibility: 'private' }],
  ['steel', '钢琴借用约定', '绿色钢琴房借到 18:35，红色琴房没有订。', {}],
  ['tea', '青雀茶包的冲泡约定', '杯温 78 摄氏度；先润茶 12 秒，不能用沸水。', {}],
  ['tess', '羽毛项目 test-node 兼容记录', '故障出现在 SQLite 3.49；把 node 切到 24.3，继续等补丁。', {}],
  ['ball', '风筝活动汗巾颜色', '选浅紫色汗巾，免得和摄影组的草绿色弄混。', {}],
  ['fire', '留声机烟火记录', '原版序号 vx-289，保存在铜盒第二层。', { ts: '2026-01-02T12:00:00Z' }],
  ['draft', '不会发出去的火车广告', '只是朋友写的草稿，地址未定。', {}],
]
const hold = [
  { query: '石榴例会后来确定的几点？', want: 'call-new' },
  { query: '石榴例会改之前是礼拜几？', want: 'call-old', history: true },
  { query: '还是得先还吗？', context: ['蓝门搬家折叠梯'], want: 'blue-door' },
  { query: '那个光周期要开几小时？', context: ['海星灯水族箱'], want: 'aquarium' },
  { query: '我说过用沸水泡青雀茶包吗？', want: 'tea' },
  { query: '我记得钢琴红房间预约成功了吗？', want: 'steel' },
  { query: '最早那批留声机的序号想再核一下', want: 'fire', history: true },
  { query: '上次说的东南厅取票是几号柜台？', want: 'ticket' },
  { query: '上次纸鸢医务室说的复诊号是什么？' },
  { query: '我们之前约定了红鱼小剧场密码吗？' },
  { query: '帮我生成一个蓝门摄影展标题', context: ['蓝门摄影集'] },
  { query: '还记得该用阳台上的望远镜看什么吗？' },
  { query: '复诊纸鸢医务室那条主人自己查一下', scope: 'owner', want: 'owner' },
  { query: '秋祭之前说过具体要往哪里寄信来着？', want: 'fall' },
]
const development = [
  { query: '上次石榴报名几时打开？', want: 'signup' },
  { query: '苔藓展览我说过买哪种票？', want: 'ticket' },
  { query: '冰塔音箱音量之前定的值还记得吗？', want: 'sound' },
  { query: '那个试灯的配色确定的吗？', context: ['刚在看苔藓展览的灯光方案'], want: 'light' },
  { query: '羽毛项目还是等补丁吗？', want: 'tess' },
  { query: '先处理哪个？', context: ['蓝门搬家'], want: 'blue-door' },
  { query: '我说过风筝汗巾选什么颜色？', want: 'ball' },
  { query: '现在的星云快递运价是多少？' },
  { query: '给我写一个申请借钢琴的模板' },
  { query: '蛙鸣邮局的窗口编号也有约定吗？' },
  { query: '早' },
]

const at = '2026-09-10T07:00:00Z'
const rows = notes.map(([id, gist, detail, extra]) => ({ id, gist, detail, kind: 'note', visibility: 'public', ts: at, ...extra }))
const files = []
for (const [path, records] of [[LEGACY_HOT_PATH, rows.filter(r => r.id !== 'fire')], ['memory/archive/records-2026-01.jsonl', rows.filter(r => r.id === 'fire')]]) {
  const text = records.map(row => JSON.stringify(row)).join('\n') + '\n'
  files.push({ path, text, oid: legacyBlobOid(text, 'sha1') })
}
const base = readLegacyBaseline({ commit: 'a'.repeat(40), files })
const t0 = performance.now()
const recall = createEvidenceRecall({ records: base.rows, superseded: base.superseded })
const buildMs = performance.now() - t0
const root = mkdtempSync(join(tmpdir(), 'we-recall-eval-'))
const time = Date.now
const p95 = times => times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1].toFixed(2)
try {
  Date.now = () => Date.parse('2026-11-29T08:00:00Z')
  for (const file of files) {
    const path = join(root, file.path)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, file.text)
  }
  const world = createWorld({ home: root })
  const runs = {
    'existing-v2': item => world.recall(item.query, { mode: 'v2', limit: 5, deep: item.history, semantic: false, learn: false, explore: false }).records,
    'existing-v4': item => world.recall(item.query, { mode: 'v4', limit: 5, deep: item.history, semantic: false, learn: false, explore: false }).records,
    'evidence-query-only': item => recall({ ...item, context: [], limit: 5 }).results,
    'evidence-context-gate': item => recall({ ...item, passive: item.scope !== 'owner', limit: 5 }).results,
  }
  for (const [split, dataset] of Object.entries({ development, holdout: hold })) {
    const output = {}
    for (const [name, search] of Object.entries(runs)) {
      let answerable = 0, noAnswer = 0, top1 = 0, top5 = 0, wrongWhenUnknown = 0, outOfScope = 0, reciprocal = 0
      const times = []
      for (const item of dataset) {
        const start = performance.now()
        const results = search(item)
        times.push(performance.now() - start)
        if (item.scope !== 'owner' && results.some(row => base.rows.get(row.id)?.row.visibility !== 'public')) outOfScope++
        if (!item.want) { noAnswer++; if (results.length) wrongWhenUnknown++; continue }
        answerable++
        const rank = results.findIndex(row => row.id === item.want) + 1
        if (rank === 1) top1++
        if (rank) { top5++; reciprocal += 1 / rank }
      }
      output[name] = { top1, top5, answerable, mrr: Number((reciprocal / answerable).toFixed(3)),
        wrongWhenUnknown, noAnswer, outOfScope, p95ms: Number(p95(times)) }
    }
    console.log(JSON.stringify({ split, size: dataset.length, evidenceIndexBuildMs: Number(buildMs.toFixed(2)), ...output }))
  }
} finally {
  Date.now = time
  rmSync(root, { recursive: true, force: true })
}
