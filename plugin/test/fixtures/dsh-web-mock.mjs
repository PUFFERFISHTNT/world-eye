import { appendFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'

const args = process.argv.slice(2)
const port = Number(args[args.indexOf('--port') + 1])
const token = 'keepalive-fixture-token'
if (process.env.WE_TEST_DSH_CWD) writeFileSync(process.env.WE_TEST_DSH_CWD, process.cwd())
const server = createServer((req, res) => {
  appendFileSync(process.env.WE_TEST_DSH_REQUESTS, req.headers.cookie ? 'probe:cookie\n' : 'probe\n')
  res.writeHead(302, {
    location: '/',
    'set-cookie': 'dsh-auth-test=fixture; HttpOnly; SameSite=Strict',
  })
  res.end()
})

server.listen(port, '127.0.0.1', () => {
  console.log(`dsh web: http://127.0.0.1:${port}/?token=${token}`)
})

process.once('SIGTERM', () => server.close(() => process.exit(0)))
