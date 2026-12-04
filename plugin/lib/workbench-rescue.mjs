/**
 * lib/workbench-rescue.mjs —— 看门狗「叫模型」的那一半（2026-11-02 00:5x）
 * ============================================================================
 * 从 scripts/workbench-watchdog.mjs 抽出来，因为控制台的服务端也要用同一份
 * （每 60 秒本地扫一轮，卡住才起这个会话）。
 *
 * 规矩：
 *   · 只诊断，不重跑：读日志尾，写「卡在哪 / 下一步 / 可能错在哪」；
 *   · 不碰 records/memory，不发任何公开内容，不改别人的院子；
 *   · 产物落在 workbench/alerts/<taskId>.md（追加，不改前面的事实）。
 * ============================================================================
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { kernelLaunch } from './kernel.mjs'
import { headlessEnv } from './reload.mjs'
import { tailLog, wbDir } from './workbench.mjs'

export const alertFileOf = (root, taskId) => join(wbDir(root), 'alerts', `${taskId}.md`)

export function rescueWithModel(stuck, { root } = {}) {
  if (!root) throw new Error('rescueWithModel 要 root')
  const dir = join(wbDir(root), 'alerts')
  mkdirSync(dir, { recursive: true })
  const file = alertFileOf(root, stuck.id)
  const tail = tailLog(stuck.to, { lines: 60, root })
  const head = [
    `# 卡住单 ${stuck.id}`,
    '',
    `- 工人：${stuck.to}`,
    `- 标题：${stuck.title}`,
    `- 判据：${stuck.why} · 跑龄 ${Math.round(stuck.ageMs / 60000)} 分钟 · pid ${stuck.pid || '无'}（${stuck.alive ? '还活着' : '已退出'}）`,
    `- 抓到：${new Date().toISOString()}`,
    '',
    '## 日志尾（最近 60 行）',
    '```',
    tail || '(没有日志)',
    '```',
    '',
    '## 值守的诊断',
    '',
  ].join('\n')
  try { appendFileSync(file, head, 'utf8') } catch { /* 写不上就只起会话 */ }
  const prompt = `你是「世界之眼·工坊」的值守，只做一件事：诊断一单卡住的活，不重跑、不改别人的东西、不发任何公开内容。

卡住的单：${stuck.id}，工人 ${stuck.to}，标题「${stuck.title}」，判据 ${stuck.why}，跑龄约 ${Math.round(stuck.ageMs / 60000)} 分钟。
日志和已抓到的事实都在：${file}

请读那个文件（含日志尾），然后用 3–6 行写清：
1) 最可能卡在哪（引用日志里的原句/错误）；
2) 下一步该怎么做（重派 / 换工人 / 拆小 / 等人）；
3) 要是我判断错，最可能错在哪。

把这段直接**追加**到 ${file} 末尾（用 bash 的 cat >> 或 edit），不要改前面的事实，不要动 records/memory，不要发消息。做完就退出。`
  const dsh = kernelLaunch({ profile: 'headless' })
  const args = [...dsh.args, '--profile', dsh.profile || 'headless', prompt]
  const child = spawn(dsh.command, args, {
    cwd: wbDir(root), detached: true, stdio: 'ignore', shell: dsh.shell || false,
    env: headlessEnv({ ...dsh.env, WORLD_EYE_HOME: root, DSH_WORLD_EYE_WAKE: 'watchdog' }),
  })
  child.unref()
  return { ok: true, spawned: true, pid: child.pid, note: file }
}
