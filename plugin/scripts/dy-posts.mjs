#!/usr/bin/env node
/**
 * scripts/dy-posts.mjs —— 刷一份抖音作品快照给控制台读
 *
 * 控制台不能自己去开浏览器（那是几十秒的重活），所以「账号」页只读
 * ~/.dsh/world-eye/douyin/my-posts.json；这份快照由这个脚本按需刷新。
 *
 *   node scripts/dy-posts.mjs [--days 90]
 *
 * 只读，不发任何东西。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createWorld } from '../lib/core.mjs'

const HOME = process.env.WORLD_EYE_HOME || join(homedir(), '.dsh', 'world-eye')
const days = Math.max(1, Math.min(90, Number((process.argv.find((a) => a.startsWith('--days=')) || '').split('=')[1] ||
  (process.argv.indexOf('--days') >= 0 ? process.argv[process.argv.indexOf('--days') + 1] : 90)) || 90))

const out = (o) => console.log(typeof o === 'string' ? o : JSON.stringify(o, null, 2))

const world = createWorld()
const [who, posts] = await Promise.all([
  world.douyinCall('whoami', {}).catch((e) => ({ ok: false, error: String(e?.message || e) })),
  world.douyinCall('myPosts', { days }).catch((e) => ({ ok: false, error: String(e?.message || e) })),
])

if (!posts?.ok) {
  out({ ok: false, error: posts?.error || '取不到作品', hint: posts?.hint, needLogin: posts?.needLogin })
  process.exit(1)
}

/* 作品列表不给封面/作者；拿前几条的详情补一下（最多 5 条，失败不影响快照） */
const items = (posts.items || []).map((x) => ({ ...x }))
let author = ''
for (const it of items.slice(0, 5)) {
  if (it.cover && it.author) continue
  try {
    const v = await world.douyinCall('video', { awemeId: it.awemeId })
    if (v?.ok !== false) {
      if (!it.cover && v.cover) it.cover = v.cover
      if (!it.author && v.author) { it.author = v.author; if (!author) author = v.author }
    }
  } catch { /* 一条补不上不算失败 */ }
}

const snap = {
  at: new Date().toISOString(),
  nickname: who?.nickname || author || items[0]?.author || '',
  uid: who?.uid || '',
  loggedIn: Boolean(who?.loggedIn),
  days,
  count: posts.count ?? items.length,
  complete: Boolean(posts.complete),
  items,
}
const dir = join(HOME, 'douyin')
mkdirSync(dir, { recursive: true })
writeFileSync(join(dir, 'my-posts.json'), JSON.stringify(snap, null, 2) + '\n')
out({ ok: true, at: snap.at, count: snap.count, file: join(dir, 'my-posts.json') })
