import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const winKeys = {
  enter: 13, tab: 9, escape: 27, space: 32, backspace: 8, up: 38,
  down: 40, left: 37, right: 39, home: 36, end: 35,
}

function run(file, args, { geometry, stdin } = {}) {
  return new Promise((resolve) => {
    const child = spawn(file, args, {
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
      env: { ...process.env, WE_DESKTOP_GEOMETRY: geometry ?? '' },
    })
    let output = ''
    let exceeded = false
    const timer = setTimeout(() => child.kill(), 4500)
    child.stdout.on('data', (chunk) => {
      if (output.length + chunk.length < 2048) output += String(chunk)
      else { exceeded = true; child.kill() }
    })
    child.stdin.on('error', () => {})
    child.stdin.end(stdin)
    child.on('error', () => { clearTimeout(timer); resolve(null) })
    child.on('close', (code) => { clearTimeout(timer); resolve(code === 0 && !exceeded ? output.trim() : null) })
  })
}

export function desktopAdapter(helper, platform = process.platform) {
  if (!['darwin', 'win32'].includes(platform)) throw new Error('A desktop adapter is not available on this platform')
  const windows = platform === 'win32'
  return {
    async state() {
      const output = await run(helper, ['remote-info'])
      const match = /^(-?\d+,-?\d+,\d+,\d+);([01]);([01])$/.exec(output ?? '')
      if (!match) return null
      const bounds = match[1].split(',').map(Number)
      if (!bounds.every(Number.isSafeInteger) || bounds[2] < 1 || bounds[3] < 1) return null
      return { bounds, geometry: match[1], view: match[2] === '1', control: match[3] === '1' }
    },
    async capture({ geometry }) {
      const dir = await mkdtemp(join(tmpdir(), 'world-eye-desktop-'))
      try {
        const raw = join(dir, 'frame.jpg')
        if (windows) {
          if (await run(helper, ['remote-shot', '1280', raw], { geometry }) === null) return null
        } else {
          if (await run('/usr/sbin/screencapture', ['-x', '-m', '-t', 'jpg', raw]) === null) return null
          const scaled = join(dir, 'frame-small.jpg')
          if (await run('/usr/bin/sips', ['-Z', '1280', raw, '--out', scaled]) === null) return null
          if ((await stat(scaled)).size > 3 * 1024 * 1024) return null
          return await readFile(scaled)
        }
        if ((await stat(raw)).size > 3 * 1024 * 1024) return null
        return await readFile(raw)
      } finally { await rm(dir, { recursive: true, force: true }) }
    },
    async input(value, { geometry, bounds: [left, top, w, h] }) {
      const { action, x, y, x2, y2, dx, dy, text, key } = value
      const point = (u, v) => [left + Math.round(u * (w - 1)), top + Math.round(v * (h - 1))]
      let args
      let stdin
      switch (action) {
        case 'click':
        case 'move': args = point(x, y); break
        case 'drag': args = [...point(x, y), ...point(x2, y2)]; break
        case 'scroll': args = windows ? [...point(x, y), dx, dy] : [dx * 45, dy * 45]; break
        case 'type':
          args = []
          stdin = (windows ? Buffer.from(text, 'utf8').toString('base64') : text) + '\n'
          break
        case 'key': args = [windows ? winKeys[key] ?? key.toUpperCase().charCodeAt(0) : key]; break
        default: return false
      }
      return await run(helper, ['remote-' + action, ...args.map(String)], { geometry, stdin }) !== null
    },
  }
}
