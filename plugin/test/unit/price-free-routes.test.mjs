import assert from 'node:assert/strict'
import { test } from 'node:test'
import { routeBilled } from '../../lib/price.mjs'

test('routeBilled：workbuddy 的 hy4free / deepseek-v4.1-flash 是 free 档，别的路线照价记', () => {
  assert.equal(routeBilled('workbuddy', 'deepseek-v4.1-flash'), false)
  assert.equal(routeBilled('workbuddy', 'hy4free'), false)
  assert.equal(routeBilled('workbuddy', 'deepseek-flash'), true)
  assert.equal(routeBilled('deepseek-official', 'deepseek-flash'), true)
  assert.equal(routeBilled('iluvatar-dsv41-sub2api', 'dsv41'), false)
  assert.equal(routeBilled('', 'x'), true)
})
