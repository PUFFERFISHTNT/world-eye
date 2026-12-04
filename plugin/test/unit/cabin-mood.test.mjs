import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { once } from 'node:events'
import { createWorldLib } from '../../lib/world.mjs'
import { cabinMoodCause } from '../../lib/cabin-mood.mjs'

test('mood describes the completed native event and ignores lingering status or decay', () => {
  const now = Date.now()
  const status = {
    hunger:'有点渴', feeling:{ last:'泡完脚，腿暖了' },
    moodEvidence:{ feelingAt:now - 2000, actions:[
      { at:now - 1800, use:'foot_bath', place:'暖汤屋', label:'泡脚歇一会儿', detail:'泡完脚，腿暖了' },
    ] },
  }
  assert.deepEqual(cabinMoodCause(status, {}, 6, now), { kind:'warm', note:'暖汤屋 · 泡脚歇一会儿：泡完脚，腿暖了' })
  assert.equal(cabinMoodCause(status, { gameFeelingAt:now - 2000 }, -6, now), null)
  assert.equal(cabinMoodCause(status, {}, -6, now + 200_000), null)
  status.moodEvidence.actions = [{ at:now, use:'harvest', place:'清溪村', label:'收获成熟作物', detail:'收到 3 根萝卜' }]
  assert.deepEqual(cabinMoodCause(status, {}, 7, now), { kind:'eat', note:'清溪村 · 收获成熟作物：收到 3 根萝卜' })
})

test('settled shared matches reach the authority once across sync and restart', { timeout:3000 }, async t => {
  const now = Date.now()
  const match = { id:'one', at:now, kind:'gomoku', name:'五子棋', residentResult:'won', playerResult:'lost', moodEvent:true }
  const status = { connected:true, feeling:{ energy:63, joy:65 }, sharedGames:[], moodEvidence:{ feelingAt:now, actions:[] } }
  let deliver
  const pushed = new Promise(resolve => { deliver = resolve })
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/mood') {
      let body = ''; for await (const chunk of req) body += chunk
      const row = JSON.parse(body)
      if (row.cause === '和你玩五子棋，我赢了') deliver(row)
    }
    res.setHeader('Content-Type','application/json')
    res.end(JSON.stringify(req.url === '/v1/status' ? status : { ok:true }))
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const home = await mkdtemp(join(tmpdir(), 'cabin-mood-test-'))
  t.after(() => rm(home, { recursive:true, force:true }))
  async function put(path, data) { await mkdir(dirname(path), { recursive:true }); await writeFile(path, JSON.stringify(data)) }
  await put(join(home,'projects/pixel-house/cabin-src/data/bridge.json'), { url:`http://127.0.0.1:${server.address().port}`, token:'fixture' })
  const mfile = join(home,'state/mood.json')
  const mood = async () => JSON.parse(await readFile(mfile,'utf8'))
  const lastFeeling = { word:'专注', note:'想把手上的事写完' }
  await put(mfile, { value:62, mood:'专注', at:now, carry:0, lastFeeling })
  const world = createWorldLib(home)
  await world.syncFromBridge({ appraiseSharedGames:true })
  assert.equal((await mood()).value, 62, 'no outcome while playing or declining')
  status.sharedGames = [match, match, { ...match, id:'old', at:now - 90_000_000 }, { ...match, id:'legacy', moodEvent:false }]
  status.feeling.joy = 71
  await world.syncFromBridge()
  assert.equal((await mood()).value, 62, 'status poll suppresses the duplicate numeric guess')
  const first = await world.syncFromBridge({ appraiseSharedGames:true })
  await createWorldLib(home).syncFromBridge({ appraiseSharedGames:true })
  const saved = await mood()
  assert.equal(saved.worldHistory.length, 1)
  assert.deepEqual(saved.worldSharedMatches, ['one'])
  assert.equal(saved.worldHistory[0].note, '和你玩五子棋，我赢了')
  assert.equal(saved.history[0].matchId, 'one')
  assert(saved.value > 62 && saved.value <= 64)
  assert.equal(first.joy, Math.round(saved.value))
  assert.equal(saved.mood, '专注')
  assert.deepEqual(saved.lastFeeling,lastFeeling)
  assert.equal((await pushed).word, '专注')
})
