// 2026-11-06 · 网络解析自检（醒来前那道闸）
//
// 为什么要有它：
//   11-06 早上这台 Mac 的系统 DNS 配置丢了（`scutil --dns` 报 "No DNS configuration available"）。
//   网络本身是好的：ping 路由器通、dig 直连 DNS 通、拿 IP 直连 api.deepseek.com 回 401。
//   但所有新起的进程走 getaddrinfo 都 ENOTFOUND，包括醒来内核。
//   于是每轮醒来都：解析失败 → TRANSPORT Connection error × 30 → exit 1。
//   兜底闹钟只看到「没闹钟」，就每 16 分钟叫一次，连着崩了八轮，看着像「自己停了」。
//
// 这道闸做的事：醒来之前先问一句「现在能不能连上 API」。
//   不能 → 干脆别起（起了也是崩），把下一次醒来推到 60 分钟后，并留一条能看懂的日志。
//   能 → 照旧。
//
// 为什么用 curl 而不是 node 的 dns：要走的就是「子进程新建连接」那条路，curl 正好是。
//   DNS 好时它拿到 401（没带 key，正常）；DNS 坏时拿到 000（连都没连上）。

'use strict'

const { execFileSync } = require('node:child_process')

const CURL = '/usr/bin/curl'

/**
 * 同步探一次：能不能连上 DeepSeek API。
 * @returns {{ok: boolean, code: string, ms: number, error?: string}}
 */
function probeNetSync({ url = 'https://api.deepseek.com/models', timeoutSec = 6 } = {}) {
  const t0 = Date.now()
  try {
    const out = execFileSync(CURL, [
      '-s', '-o', '/dev/null', '-w', '%{http_code}',
      '--max-time', String(timeoutSec),
      url,
    ], { encoding: 'utf8', timeout: (timeoutSec + 2) * 1000 })
    const code = String(out).trim()
    // 401 = 连上了但没带 key（正常）；000 = 连都没连上
    return { ok: code !== '000' && code !== '', code, ms: Date.now() - t0 }
  } catch (e) {
    return { ok: false, code: '000', ms: Date.now() - t0, error: String((e && e.message) || e).slice(0, 200) }
  }
}

module.exports = { probeNetSync }
