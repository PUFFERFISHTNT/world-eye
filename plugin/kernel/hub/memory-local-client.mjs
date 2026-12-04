import { request } from 'node:http'
import { checkMemorySocket } from './private-memory-config.mjs'
import { hubError } from './types.mjs'

/** Deliberately ignores the HTTP host. The only destination is the private socket. */
export function memorySocketFetcher(path) {
  return (endpoint, options) => new Promise((resolve, reject) => {
    checkMemorySocket(path)
    const unavailable = () => hubError('MEMORY_AUTHORITY_UNAVAILABLE', 'Local memory authority is unavailable')
    const body = options.body
    const req = request({ socketPath: path, path: endpoint.pathname + endpoint.search, agent: false,
      signal: options.signal, method: options.method || 'GET', headers: {
        ...options.headers, ...(body ? { 'content-length': Buffer.byteLength(body) } : {}),
      } }, response => {
      let size = 0
      const chunks = []
      response.on('error', () => reject(unavailable()))
      response.on('data', chunk => {
        size += chunk.length
        if (size > 1024 * 1024) {
          reject(unavailable())
          req.destroy()
        } else chunks.push(chunk)
      })
      response.on('end', () => {
        const status = response.statusCode
        resolve({ status, ok: status >= 200 && status < 300,
          json: async () => JSON.parse(Buffer.concat(chunks).toString('utf8')) })
      })
    })
    req.once('error', () => reject(unavailable()))
    req.end(body)
  })
}
