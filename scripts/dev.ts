import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { POST } from '../api/chat.js'

// Only serve the public page and the chat function, never the project directory.
const port = Number(process.env.PORT || 3000)
const origin = 'http://127.0.0.1:' + port
createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && ['/', '/index.html'].includes(req.url?.split('?')[0] || '')) {
      const page = await readFile('作品集-正式版.html')
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page)
      return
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
