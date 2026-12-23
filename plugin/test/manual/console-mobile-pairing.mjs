#!/usr/bin/env node
/**
 * test/manual/console-mobile-pairing.mjs —— 手机视口下「连接 Mac 的记忆」实测（手动跑，不进单测）
 * ============================================================================
 * 干什么：起一个隔离的「Mac」记忆权威 + 配对网关（自签证书，真 TLS），再起一个隔离的
 *         「手机」控制台（console/server.mjs），用 390×844 的移动视口（Chromium，移动 UA）
 *         打开 设置 → 此设备 → 共享记忆，粘贴配对码，点「连接 Mac 的记忆」，验：
 *           ① 页面无横向滚动；
 *           ② 空码 / 错码有中文报错；
 *           ③ 真配对码点下去：提示「已配对…」，手机根写 state/memory-authority/binding.json，
 *              Mac 配对库里多出一条 scope=memory 的设备。
 * 不是 DSH GO 的 WebView 本体：同宽同 UA 的 Chromium 视口，用来在没有真机时先验控制台这一侧。
 *
 * 用法：
 *   node test/manual/console-mobile-pairing.mjs [--lan-ip 192.168.0.107] [--out DIR]
 * 依赖：
 *   - node >= 22.13（node:sqlite）
 *   - playwright-core：默认找 PLAYWRIGHT_CORE、~/.dsh/tools/rea/node_modules/playwright-core、
 *     ~/dsh_workspace/loomnote/node_modules/playwright；浏览器用 ms-playwright 缓存里的 chromium。
 */
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { networkInterfaces, homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PLUGIN = fileURLToPath(new URL('../../', import.meta.url))
const imp = p => import(pathToFileURL(join(PLUGIN, p)).href)

const args = process.argv.slice(2)
const arg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const LAN_IP = arg('--lan-ip') || Object.values(networkInterfaces()).flat()
  .find(i => i && !i.internal && i.family === 'IPv4' && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(i.address))?.address
if (!LAN_IP) { console.error('没有私网 IPv4，传 --lan-ip'); process.exit(2) }
const PAIR_PORT = Number(arg('--port') || 47826)
const CONSOLE_PORT = Number(arg('--console-port') || 8801)
const OUT = arg('--out') || mkdtempSync('/tmp/we-console-mobile-')
mkdirSync(OUT, { recursive: true })

const { prepareMemoryCutover } = await imp('scripts/prepare-memory-cutover.mjs')
const { restoreMemoryCutover } = await imp('scripts/restore-memory-cutover.mjs')
const { serveLocalMemory } = await imp('scripts/serve-local-memory.mjs')
const { openPairedLan } = await imp('lib/paired-lan-store.mjs')
const { ensurePairingCertificate } = await imp('lib/paired-lan-certificate.mjs')
const { createPairedLanGateway } = await imp('lib/paired-lan-gateway.mjs')
const { createPairedMemoryGateway } = await imp('lib/host/paired-memory-gateway.mjs')
const { memoryPairCode } = await imp('lib/host/memory-pairing-setup.mjs')

const dir = mkdtempSync('/tmp/we-console-mobile-fixture-')
chmodSync(dir, 0o700)
const old = join(dir, 'legacy'), root = join(dir, 'mac'), data = join(dir, 'journal')
const authority = join(dir, 'authority.json'), grants = join(dir, 'grants.json')
const socket = join(dir, 'memory.sock'), stage = join(dir, 'staging')
const generation = 'fixture-mac-v1'
mkdirSync(join(old, 'memory'), { recursive: true })
mkdirSync(join(root, 'state', 'memory-authority'), { recursive: true, mode: 0o700 })
writeFileSync(join(old, 'memory', 'records.jsonl'), [
  { id: 'mercury-public', gist: 'mercury torque chart', detail: 'quasarpassword', visibility: 'public' },
  { id: 'mercury-private', gist: 'classified dial privateonlykey', visibility: 'private' },
].map(row => JSON.stringify({ ...row, kind: 'note', ts: new Date().toISOString() })).join('\n') + '\n')
const git = (...a) => execFileSync('git', ['-C', old, ...a], { stdio: 'pipe' })
git('init', '-q'); git('add', 'memory'); git('-c', 'user.name=Fixture', '-c', 'user.email=f@e.test', 'commit', '-qm', 'base')
await prepareMemoryCutover({ checkout: old, staging: stage, freezeLegacy: true })
await restoreMemoryCutover({ staging: stage, target: data })
writeFileSync(authority, JSON.stringify({ socket, generation, journalPath: join(data, 'authority.git'), grantsFile: grants }), { mode: 0o600 })
writeFileSync(grants, '{}', { mode: 0o600 })
const daemon = await serveLocalMemory(authority)
const store = openPairedLan(root)
const { tls, pin, keyPin } = await ensurePairingCertificate(root, LAN_IP)
const base = `https://${LAN_IP}:${PAIR_PORT}`
const gateway = createPairedLanGateway({ tls, authority: `${LAN_IP}:${PAIR_PORT}`, store, allowLoopback: true,
  readHost: () => ({ baseUrl: 'http://127.0.0.1:1', token: 'isolated-pairing-fixture' }), memory: createPairedMemoryGateway(root) })
await new Promise((resolve, reject) => { gateway.server.once('error', reject); gateway.server.listen(PAIR_PORT, LAN_IP, resolve) })
const invite = store.issue({ base, pin, keyPin, name: 'Fixture Mac', scope: 'memory' })
const code = memoryPairCode(generation, invite.code)

const phone = join(dir, 'phone'); mkdirSync(phone, { recursive: true })
const child = spawn(process.execPath, [join(PLUGIN, 'console', 'server.mjs')], {
  env: { ...process.env, WORLD_EYE_HOME: phone, WORLD_EYE_ISOLATED_HOST: '1', WORLD_EYE_CONSOLE_PORT: String(CONSOLE_PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let log = ''
child.stdout.on('data', d => { log += d }); child.stderr.on('data', d => { log += d })
for (let i = 0; i < 100 && !/世界之眼控制台/.test(log); i++) await new Promise(r => setTimeout(r, 200))

const require = createRequire(import.meta.url)
const pwPaths = [process.env.PLAYWRIGHT_CORE, join(homedir(), '.dsh/tools/rea/node_modules/playwright-core'),
  join(homedir(), 'dsh_workspace/loomnote/node_modules/playwright')].filter(Boolean)
let pw
for (const p of pwPaths) { try { pw = require(p); break } catch {} }
if (!pw) { console.error('没找到 playwright-core（设 PLAYWRIGHT_CORE）'); child.kill(); process.exit(2) }
const cache = join(homedir(), 'Library/Caches/ms-playwright')
let exe
for (const d of (existsSync(cache) ? readdirSync(cache).filter(x => x.startsWith('chromium-')).sort().reverse() : [])) {
  for (const rel of ['chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chrome-mac/Chromium.app/Contents/MacOS/Chromium']) {
    const p = join(cache, d, rel)
    if (!exe && existsSync(p)) exe = p
  }
}
const browser = await pw.chromium.launch({ headless: true, ...(exe ? { executablePath: exe } : {}) })
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
  userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/UQ1A.240205.004; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36' })
const page = await context.newPage()
const pageErrors = []
page.on('pageerror', e => pageErrors.push(e.message))
await page.goto(`http://127.0.0.1:${CONSOLE_PORT}/?set=device-local#settings`, { waitUntil: 'networkidle' })
await page.waitForSelector('[data-memory-setup]', { timeout: 15000 })
await page.waitForTimeout(600)
const layout = await page.evaluate(() => ({ innerWidth: innerWidth, scrollWidth: document.documentElement.scrollWidth }))
await page.screenshot({ path: join(OUT, '01-device-local.png') })
await page.click('[data-memory-setup] summary')
await page.click('[data-memory-claim]')
await page.waitForTimeout(300)
const emptyMessage = await page.textContent('[data-memory-status]')
await page.fill('[data-memory-input]', 'we-memory:1:testgen:we-host:1:bogus')
await page.click('[data-memory-claim]')
await page.waitForFunction(prev => (document.querySelector('[data-memory-status]')?.textContent || '').trim() !== prev, emptyMessage, { timeout: 15000 })
const badMessage = await page.textContent('[data-memory-status]')
await page.screenshot({ path: join(OUT, '02-bad-code.png') })
await page.fill('[data-memory-input]', code)
await page.click('[data-memory-claim]')
await page.waitForFunction(() => (document.querySelector('[data-memory-status]')?.textContent || '').startsWith('已配对'), null, { timeout: 30000 })
await page.waitForTimeout(400)
const okMessage = await page.textContent('[data-memory-status]')
await page.screenshot({ path: join(OUT, '03-paired.png') })
const bindingFile = join(phone, 'state', 'memory-authority', 'binding.json')
const result = {
  viewport: '390x844 (Chromium mobile UA)', layout, emptyMessage, badMessage, okMessage,
  bindingWritten: existsSync(bindingFile), macDevices: store.list().map(d => ({ scope: d.scope, label: d.label })),
  pageErrors, screenshots: OUT,
}
writeFileSync(join(OUT, 'result.json'), JSON.stringify(result, null, 2))
console.log(JSON.stringify(result, null, 2))
await browser.close()
child.kill()
try { gateway.server.closeAllConnections?.(); gateway.server.close() } catch {}
try { await daemon.close?.() } catch {}
try { store.close() } catch {}
