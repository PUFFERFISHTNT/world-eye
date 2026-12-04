/**
 * test/unit/lan-auth-guard.test.mjs —— LAN 口的来源闸与鉴权限速（2026-11-26）
 * 跑：node --test test/unit/lan-auth-guard.test.mjs
 *
 * 合同（主人 11-26 定的硬规矩，写在 self/security-audit-2026-11-26.md §二）：
 *   · 只认私网来源（10/8、172.16/12、192.168/16、127/8、链路本地、ULA）；公网来源不看令牌也 403。
 *   · 同一 IP 1 分钟内 10 次鉴权失败 → 封 10 分钟；成功不计数。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  isPrivateAddress,
  normalizeAddr,
  authBlocked,
  noteAuthFailure,
  resetAuthGuard,
  AUTH_FAIL_LIMIT,
  AUTH_BLOCK_MS,
} from '../../lib/lan.mjs'

test('normalizeAddr 去掉 IPv4-mapped 前缀', () => {
  assert.equal(normalizeAddr('::ffff:192.168.1.5'), '192.168.1.5')
  assert.equal(normalizeAddr('192.168.1.5'), '192.168.1.5')
  assert.equal(normalizeAddr(undefined), '')
})

test('私网来源放行：10/8、172.16/12、192.168/16、127/8、链路本地、ULA、::1', () => {
  for (const ip of [
    '127.0.0.1',
    '::1',
    '::ffff:127.0.0.1',
    '10.4.0.17',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.50.144',
    '169.254.3.9',
    'fe80::1',
    'fd00::1',
  ]) {
    assert.equal(isPrivateAddress(ip), true, `${ip} 应算私网`)
  }
})

test('公网来源一律拒：不看令牌', () => {
  for (const ip of [
    '8.8.8.8',
    '198.51.100.7',
    '172.15.0.1', // 172.32 边界外
    '172.32.0.1',
    '192.167.1.1',
    '100.64.0.1',
    '',
    'not-an-ip',
  ]) {
    assert.equal(isPrivateAddress(ip), false, `${ip} 不该算私网`)
  }
})

test('失败计数：满 10 次封 10 分钟，窗口外的旧失败不算', () => {
  resetAuthGuard()
  const ip = '192.168.50.9'
  const t0 = 1_800_000_000_000
  for (let i = 0; i < AUTH_FAIL_LIMIT - 1; i++) noteAuthFailure(ip, t0 + i)
  assert.equal(authBlocked(ip, t0), false, '9 次还不该封')
  noteAuthFailure(ip, t0 + 100)
  assert.equal(authBlocked(ip, t0 + 100), true, '第 10 次该封')
  assert.equal(authBlocked(ip, t0 + 100 + AUTH_BLOCK_MS - 1), true, '封期内仍拒')
  assert.equal(authBlocked(ip, t0 + 100 + AUTH_BLOCK_MS + 1), false, '封到期自动放行')

  // 同一个 IP 的旧失败落在 60 秒窗口外 → 不累计（另起一个 IP 验，互不干扰）
  resetAuthGuard()
  const ip2 = '192.168.50.10'
  for (let i = 0; i < AUTH_FAIL_LIMIT - 1; i++) noteAuthFailure(ip2, t0 + i * 60_000)
  assert.equal(authBlocked(ip2, t0 + 10 * 60_000), false, '一分钟窗口外的失败不该累计成封禁')
})

test('封禁只针对那个 IP，不影响别人', () => {
  resetAuthGuard()
  const bad = '192.168.50.11'
  for (let i = 0; i < AUTH_FAIL_LIMIT; i++) noteAuthFailure(bad)
  assert.equal(authBlocked(bad), true)
  assert.equal(authBlocked('192.168.50.12'), false)
})
