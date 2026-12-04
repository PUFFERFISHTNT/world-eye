import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { extname, join, win32 } from 'node:path'
import * as winbox from './winbox.mjs'

const actions = new Set(['transcribe', 'rhythm', 'melody', 'chords', 'structure', 'stems', 'all'])
const isWindowsPath = value => typeof value === 'string' && /^[A-Za-z]:[\\/]/.test(value) && !/[\x00-\x1f]/.test(value)
const literal = value => "'" + String(value).replaceAll("'", "''") + "'"
const skipped = (action, error, detail) => ({ ok: false, action, error, skipped: true, ...(detail ? { detail } : {}) })

// Windows PowerShell's native argument handling can change quotes. Only pass
// ASCII here, then reconstruct the actual paths and argv inside Python.
const pythonRunner = 'import base64,json,os,runpy,sys; ' +
  'entry,*args=json.loads(base64.b64decode(sys.argv[1])); ' +
  'sys.argv=[entry,*args]; sys.path.insert(0,os.path.dirname(entry)); runpy.run_path(entry,run_name="__main__")'
/** 把一次 SoundTry 的结果翻成 eye_audio 的返回形状。 */
function fromWindows(action, w, args) {
  const d = w.data || {}
  const base = { backend: 'windows', machine: 'windows' }
  if (action === 'transcribe' || action === 'all') {
    const cues = Array.isArray(d.cues) ? d.cues
      : (Array.isArray(d.transcript?.cues) ? d.transcript.cues : [])
    const segs = cues.map((c) => ({ start: c.start, end: c.end, text: c.text }))
    const out = {
      ...base,
      ok: true,
      action,
      engine: 'faster-whisper (Windows GPU)',
      language: d.language || d.transcript?.language || args?.lang || 'zh',
      duration: d.duration ?? d.transcript?.duration,
      coverage: d.coverage,
      segments: segs,
      text: segs.map((s) => s.text).join('\n'),
      raw: action === 'all' ? { rhythm: d.rhythm, melody: d.melody, chords: d.chords } : undefined,
      note: 'Windows 那颗耳朵转的（GPU + medium）；同音字会错，专名回原片核一遍。',
    }
    return out
  }
  return { ...base, ok: true, action, data: d, text: w.text }
}

export function createWindowsAudio({ options = () => undefined, transport = winbox, log = () => {} } = {}) {
  function connection() {
    try {
      const settings = options()
      if (settings?.enabled === false) return null
      const cfg = transport.loadCfg()
      if (cfg.enabled !== true || !transport.ready(cfg) || !isWindowsPath(cfg.remoteRoot)) return null
      const root = win32.normalize(cfg.remoteRoot)
      const install = settings?.installPath ?? win32.join(root, 'repos', 'dsh-soundtry')
      const python = settings?.pythonPath ?? win32.join(install, 'runtime', 'venv', 'Scripts', 'python.exe')
      const entry = settings?.entryPath ?? win32.join(install, 'python', 'soundtry.py')
      if (![install, python, entry].every(isWindowsPath)) return null
      return { cfg: { ...cfg, remoteRoot: root.replaceAll('\\', '/') }, root, install, python, entry }
    } catch { return null }
  }

  async function viaWindows(action, args = {}) {
    if (!actions.has(action)) return skipped(action, 'Windows 音频后端不支持此操作。')
    const link = connection()
    if (!link) return skipped(action, 'Windows 音频后端未启用或未配置。')
    const { cfg, root, install, python, entry } = link
    const raw = String(args.input ?? '').trim()
    if (!raw) return skipped(action, '没给 input')
    const input = raw.startsWith('~/') ? join(homedir(), raw.slice(2)) : raw
    const remoteInput = isWindowsPath(input)
    if (!remoteInput && !existsSync(input)) return skipped(action, '本机输入文件不存在。')
    const staging = win32.join(root, 'tmp', 'stage')
    const ext = extname(input)
    let remote = remoteInput ? win32.normalize(input) : null
    let clean = false
    try {
      if (!remote) {
        // An unrelated file with the same basename and size is not the input.
        const name = 'we-audio-' + randomUUID() + (/^\.[A-Za-z0-9]{1,8}$/.test(ext) ? ext : '')
        const mkdir = await transport.ps("$ErrorActionPreference='Stop'; [IO.Directory]::CreateDirectory(" + literal(staging) + ") | Out-Null",
          { cfg, timeout: 30_000 })
        if (mkdir.code !== 0) return skipped(action, '无法准备 Windows 音频目录。')
        remote = win32.join(staging, name)
        clean = true
        const push = await transport.push(input, 'tmp/stage/' + name, { cfg, timeout: 900_000 })
        if (push.code !== 0) return skipped(action, '无法将音频发到已配置的设备。')
      }
      const argv = [entry, action, remote]
      if (action === 'transcribe') {
        argv.push('--model=' + String(args.model || 'medium'))
        if (args.lang && args.lang !== 'auto') argv.push('--lang=' + String(args.lang))
        if (args.prompt) argv.push('--prompt=' + String(args.prompt))
        if (args.vad === false) argv.push('--vad-mode=off')
      }
      if (action === 'melody' && Array.isArray(args.windows)) {
        for (const window of args.windows) if (String(window ?? '').trim()) argv.push('--window=' + String(window).trim())
      }
      const packed = Buffer.from(JSON.stringify(argv), 'utf8').toString('base64')
      const command = "$ErrorActionPreference='Stop'; $env:PYTHONIOENCODING='utf-8'; $env:PYTHONUTF8='1'; " +
        'Set-Location -LiteralPath ' + literal(install) + '; & ' + literal(python) + ' -c ' + literal(pythonRunner) + ' ' + literal(packed) + '; exit $LASTEXITCODE'
      const requested = Number(args.timeoutSeconds)
      const timeout = Number.isFinite(requested) && requested > 0 ? Math.min(requested, 3600) * 1000 : 900_000
      log('[audio] windows ' + action)
      // If the connection dropped during execution, the remote process could
      // still be reading this file. Don't delete it until the worker exited.
      clean = false
      const result = await transport.ps(command, { cfg, timeout })
      clean = !remoteInput && Number.isInteger(result.code) && result.code >= 0 && result.code !== 255 && !result.timedOut
      const output = String(result.stdout || '')
      let data
      for (const line of output.split(/\r?\n/)) {
        if (!line.startsWith('@@JSON@@')) continue
        try { data = JSON.parse(line.slice(8)) } catch { /* Try the next line. */ }
      }
      if (result.code !== 0 || data?.ok !== true) return skipped(action, 'Windows 音频分析未完成。', String(result.stderr || data?.error || '').trim().slice(-1200))
      return fromWindows(action, { data, text: output.split('@@JSON@@')[0].trim() }, args)
    } catch (error) {
      return skipped(action, 'Windows 音频后端不可用。', String(error?.message ?? error).slice(-1200))
    } finally {
      if (clean) {
        try { await transport.ps('Remove-Item -LiteralPath ' + literal(remote) + ' -ErrorAction SilentlyContinue', { cfg, timeout: 15_000 }) }
        catch { /* Cleanup must not change the operation receipt. */ }
      }
    }
  }
  return { viaWindows, winReady: () => Boolean(connection()) }
}
