import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createWindowsAudio } from '../../lib/audio-windows.mjs'

const config = { enabled: true, remoteRoot: "E:\\Owner's tools", host: 'audio.test' }
const success = { code: 0, stdout: 'Local GPU\n@@JSON@@{"ok":true,"cues":[{"text":"sample line"}]}\n' }

function fixture(run = () => success) {
  const calls = []
  const transport = {
    loadCfg: () => config,
    ready: c => c.host === 'audio.test',
    async ps(script, options) {
      calls.push({ script, options })
      if (script.includes(' -c ')) return run(script)
      return { code: 0 }
    },
    async push(file, dest, options) {
      calls.push({ file, dest, options })
      return { code: 0 }
    },
  }
  return { calls, transport }
}

function unpack(command) {
  const payload = /'([A-Za-z0-9+/]+=*)'; exit \$LASTEXITCODE$/.exec(command)?.[1]
  assert.ok(payload)
  return JSON.parse(Buffer.from(payload, 'base64').toString('utf8'))
}

test('the audio adapter uses only the chosen device and transfers each input separately', async t => {
  const parent = mkdtempSync(join(tmpdir(), 'we-audio-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const file = join(parent, "song's sample.m4a")
  writeFileSync(file, 'clip')
  let settings = { enabled: false }
  const { calls, transport } = fixture()
  const audio = createWindowsAudio({ options: () => settings, transport })
  assert.equal((await audio.viaWindows('transcribe', { input: file })).ok, false)
  assert.equal(calls.length, 0)
  settings = { installPath: 'G:/Optional audio' }
  const prompt = '汐说「好」 and "rain"'
  for (let n = 0; n < 2; n++) {
    const result = await audio.viaWindows('transcribe', { input: file, prompt, vad: false, lang: 'zh-TW' })
    assert.equal(result.text, 'sample line')
  }
  const transfers = calls.filter(row => row.dest)
  const invocations = calls.filter(row => row.script?.includes(' -c '))
  const cleanup = calls.filter(row => row.script?.startsWith('Remove-Item'))
  assert.equal(transfers.length, 2)
  assert.notEqual(transfers[0].dest, transfers[1].dest)
  for (let n = 0; n < transfers.length; n++) {
    const { dest, options } = transfers[n]
    assert.match(dest, /^tmp\/stage\/we-audio-[0-9a-f-]+\.m4a$/)
    assert.equal(options.cfg.remoteRoot, "E:/Owner's tools")
    assert.deepEqual(unpack(invocations[n].script), [
      'G:\\Optional audio\\python\\soundtry.py', 'transcribe', "E:\\Owner's tools\\" + dest.replaceAll('/', '\\'),
      '--model=medium', '--lang=zh-TW', '--prompt=' + prompt, '--vad-mode=off',
    ])
    assert.ok(cleanup[n].script.includes("Owner''s tools"))
    assert.ok(cleanup[n].script.includes(dest.split('/').at(-1)))
  }
})

test('existing Windows files stay in place and a failed process cannot return success', async () => {
  const { calls, transport } = fixture(() => ({ ...success, code: 9 }))
  const audio = createWindowsAudio({ transport })
  const file = "E:\\Library\\whale's demo.wav"
  const result = await audio.viaWindows('melody', { input: file, windows: ['副歌:10:20'] })
  assert.equal(result.ok, false)
  assert.equal(calls.length, 1)
  assert.deepEqual(unpack(calls[0].script).slice(1), ['melody', file, '--window=副歌:10:20'])
})
