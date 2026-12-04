/**
 * lib/bili-record.mjs —— 把「汐自己看过的 B站视频」记进两份账
 * ============================================================================
 * 主人 2026-10-22 21:55 原话：
 *   「你自己看的B站视频记得存到刷B站插件那个记录里哦，不然看不到」
 *   「之前看过的也放进去」
 * 2026-11-01 19:43：「把刷B站用到的功能迁到世界之眼」—— 记录不能再挂在那个插件身上。
 *
 * 所以现在写两处（顺序有讲究）：
 *   ① **世界之眼自己的账本** `~/.dsh/world-eye/bili/seen.jsonl`（lib/bili-watch.mjs）——
 *      插件关掉也照样写，控制台「B站 · 刷过的视频」读的就是它；
 *   ② `~/.dsh/bili-duty/seen.md` 的「## 汐自己看过的」—— **只在那个文件存在时**写，
 *      照顾还在用刷B站插件面板的时候；文件不在不算失败（插件关了/搬走了都很正常）。
 *
 * 三条原则：
 *   ① 去重：同一个 BV 在任一份账里出现过就不再写；
 *   ② 老表只往「## 汐自己看过的」那一节的表格末尾插一行，不把表格插断；
 *   ③ **绝不抛异常、绝不阻塞看视频**：记不上就返回 {ok:false}，core.open 照常把字幕还给模型。
 * ============================================================================
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as watch from './bili-watch.mjs'

export const SECTION = '## 汐自己看过的（世界之眼）'
const TABLE_HEAD = [
  '| 日期 | BV | 标题 | UP | 状态 |',
  '| --- | --- | --- | --- | --- |',
]

const clean = (s, n = 120) => String(s ?? '')
  .replace(/[|\r\n\t]+/g, ' ')
  .replace(/\s{2,}/g, ' ')
  .trim()
  .slice(0, n)
const pad = (n) => String(n).padStart(2, '0')
const localDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const localTime = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`

/** 刷B站插件的家目录（可用 BILI_DUTY_HOME 覆盖，默认 ~/.dsh/bili-duty） */
export const dutyHome = () => process.env.BILI_DUTY_HOME || join(homedir(), '.dsh', 'bili-duty')

/**
 * 记一条：{ bv, title, author, note, at }
 * 返回 { ok:true, added } / { ok:true, skipped:'已有' } / { ok:false, why }
 */
export function recordWatched({ bv, title = '', author = '', note = '', at = Date.now(), dateOnly = false, marks = null } = {}) {
  try {
    const bvid = String(bv || '').trim()
    if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) return { ok: false, why: '不是合法的 BV 号：' + bvid }
    // ① 自己的账本先写：刷B站插件关掉以后，这条是唯一的记录
    const own = watch.recordWatched({ ref: bvid, title, author, note, at, marks, status: '汐看过' })
    const file = join(dutyHome(), 'seen.md')
    // ② 老表存在才写（插件还在时，它的面板照样能看到这一行）
    if (!existsSync(file)) {
      return own.ok ? { ...own, duty: false, why: own.skipReason || '' } : { ...own, duty: false }
    }
    const text = readFileSync(file, 'utf8')
    if (text.includes(bvid)) return { ok: true, skipped: true, why: '判重表里已经有这个 BV', own: own.ok }

    const d = new Date(Number(at) || Date.now())
    const state = '汐看过（自己挑的' + (note ? ' · ' + clean(note, 60) : '') + '）'
    const stamp = dateOnly ? localDay(d) : `${localDay(d)} ${localTime(d)}`
    const row = `| ${stamp} | ${bvid} | ${clean(title) || bvid} | ${clean(author, 40)} | ${state} |`

    const lines = text.split('\n')
    const h = lines.findIndex((l) => l.trim() === SECTION)
    if (h < 0) {
      const tail = text.replace(/\s*$/, '')
      writeFileSync(file, `${tail}\n\n${SECTION}\n\n${TABLE_HEAD.join('\n')}\n${row}\n`, 'utf8')
      return { ok: true, added: bvid, fresh: true, duty: true, own: own.ok }
    }
    // 已有这一节：扫到它表格的最后一行，插在后面
    let i = h + 1
    let lastRow = -1
    while (i < lines.length) {
      const t = lines[i].trim()
      if (t === '') { i++; continue }
      if (t.startsWith('|')) { lastRow = i; i++; continue }
      break
    }
    if (lastRow < 0) {
      lines.splice(h + 1, 0, '', ...TABLE_HEAD, row)
    } else {
      lines.splice(lastRow + 1, 0, row)
    }
    writeFileSync(file, lines.join('\n'), 'utf8')
    return { ok: true, added: bvid, duty: true, own: own.ok }
  } catch (e) {
    return { ok: false, why: String((e && e.message) || e) }
  }
}
