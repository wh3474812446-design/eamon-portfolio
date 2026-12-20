import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { open } from 'node:fs/promises'
import { extname } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { POST } from '../api/chat.js'

// Only the page and its public media directories are available over HTTP.
const mediaPath = /^\/media\/(?:assistant|home|project08|site|vendor)\/[a-z0-9][a-z0-9.-]*\.(?:css|jpg|js|mp4|png|svg|webp|woff2)$/
const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.mp4': 'video/mp4', '.webp': 'image/webp',
  '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
}

function byteRange(header: string, size: number) {
  const parts = /^bytes=(\d*)-(\d*)$/i.exec(header)
  if (!parts || (!parts[1] && !parts[2])) return null
  const start = parts[1] ? Number(parts[1]) : Math.max(0, size - Number(parts[2]))
  const end = parts[1] && parts[2] ? Math.min(Number(parts[2]), size - 1) : size - 1
  return start <= end ? { start, end } : null
}

async function serveFile(req: IncomingMessage, res: ServerResponse, path: string) {
  let file
  try {
    file = await open(path, 'r')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    res.writeHead(404).end()
    return
  }
  try {
    const { size, mtimeMs } = await file.stat()
    const tag = `W/"${size}-${mtimeMs}"`
    res.setHeader('ETag', tag)
    res.setHeader('Cache-Control', 'no-cache')
    if (req.headers['if-none-match'] === tag) {
      res.writeHead(304).end()
      return
    }
    const range = req.headers.range
    const span = range === undefined ? { start: 0, end: size - 1 } : byteRange(range, size)
    res.setHeader('Accept-Ranges', 'bytes')
    if (!span) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + size }).end()
      return
    }
    const { start, end } = span
    if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`)
    res.writeHead(range ? 206 : 200, {
      'Content-Type': types[extname(path)],
      'Content-Length': end - start + 1,
    })
    if (req.method === 'HEAD' || !size) {
      res.end()
      return
    }
    await pipeline(file.createReadStream(span), res)
  } catch (error) {
    // A seek can cancel an in-flight request before the next range starts.
    const code = (error as NodeJS.ErrnoException).code
    if (!res.destroyed || (code !== 'ERR_STREAM_PREMATURE_CLOSE' && code !== 'ECONNRESET')) throw error
  } finally {
    await file.close()
  }
}

const port = Number(process.env.PORT || 3000)
const origin = 'http://127.0.0.1:' + port
createServer(async (req, res) => {
  try {
    const path = req.url?.split('?')[0] || ''
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (path === '/media/site/wellcee.html' || path === '/media/site/hummingbird.html' || mediaPath.test(path)) return await serveFile(req, res, path.slice(1))
      if (path === '/' || path === '/index.html') return await serveFile(req, res, 'laptop-portfolio.html')
    }
    if (req.url !== '/api/chat' || req.method !== 'POST') {
      res.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 4096) {
        res.writeHead(413, { 'Content-Type': 'application/json' }).end('{"error":"提问过长。"}')
        return
      }
      chunks.push(chunk)
    }
    const controller = new AbortController()
    res.on('close', () => { if (!res.writableEnded) controller.abort() })
    const url = req.headers.host === 'localhost:' + port ? 'http://localhost:' + port : origin
    const reply = await POST(new Request(url + '/api/chat', {
      method: 'POST', signal: controller.signal, body: Buffer.concat(chunks),
      headers: { origin: req.headers.origin || '', 'content-type': req.headers['content-type'] || '' },
    }))
    res.writeHead(reply.status, Object.fromEntries(reply.headers))
    if (reply.body) for await (const part of reply.body) res.write(part)
    res.end()
  } catch {
    console.error('Local request failed')
    if (!res.headersSent) res.writeHead(500)
    res.end()
  }
}).listen(port, '127.0.0.1', () => console.log(origin))
