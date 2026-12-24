import assert from 'node:assert/strict'
import { test } from 'node:test'
import { steerWithVia } from '../../lib/host/steer.mjs'

test('插话来源：中继来的加「手机门房面板」头，飞书来的原样', () => {
  const relay = steerWithVia('在吗', { via: 'relay' })
  assert.match(relay, /^（手机 DSH GO「门房」面板 · VPS 中继；不是飞书窗口）\n在吗$/)
  assert.equal(steerWithVia('在吗', {}), '在吗')
  assert.equal(steerWithVia('在吗', undefined), '在吗')
  assert.equal(steerWithVia('在吗', { via: 'feishu' }), '在吗')
})
