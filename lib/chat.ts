import { createHmac } from 'node:crypto'
import type { Pool } from 'pg'
import { DEFAULT_MODEL, PAGES, streamDeepSeek } from './deepseek.js'
import { ChatError, digest, storage } from './storage.js'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }
const badInput = () => new ChatError(400, '请检查提问内容或刷新后再试。')

async function readInput(request: Request) {
  if (request.method !== 'POST') throw new ChatError(405, '仅支持提交问题。')
  const origin = request.headers.get('origin')
  if (!origin || origin !== new URL(request.url).origin) throw new ChatError(403, '请从作品集页面提问。')
  if (!/^application\/json(?:;|$)/i.test(request.headers.get('content-type') || ''))
    throw new ChatError(415, '请求格式不正确。')
  if (!request.body) throw badInput()
  const reader = request.body.getReader()
  const data = new Uint8Array(4096)
  let size = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    if (size + value.length > data.length) {
      await reader.cancel()
      throw new ChatError(413, '请求过长，请缩短问题。')
    }
    data.set(value, size)
    size += value.length
  }
  let body
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, size))) }
  catch { throw badInput() }
  if (!body || typeof body !== 'object') throw badInput()
  const { sessionId, requestId, question, panel } = body
  if (typeof sessionId !== 'string' || !uuid.test(sessionId) ||
      typeof requestId !== 'string' || !uuid.test(requestId)) throw badInput()
  // 只保存随机会话凭据的摘要。导出的会话号不能用来继续访客的对话。
  const identity = { session: digest(sessionId.toLowerCase()), id: requestId }
  if (Object.keys(body).length !== 4 || typeof panel !== 'string' || !Object.hasOwn(PAGES, panel) || typeof question !== 'string' ||
      !question.trim() || question.includes('\0') || !question.isWellFormed()) throw badInput()
  if (Array.from(question).length > 300) throw new ChatError(413, '每次最多提问 300 字。')
  return { ...identity, question: question.trim() as string, panel: panel as string }
}

type Config = { pool: Pool, apiKey: string, knowledge: string, fetchImpl?: typeof fetch }
export function createChatHandler({ pool, apiKey, knowledge, fetchImpl }: Config) {
  const store = storage(pool)

  return async function chat(request: Request): Promise<Response> {
    try {
      const input = await readInput(request)
      const { question, panel } = input
      const ip = request.headers.get('x-vercel-forwarded-for') || 'local'
      const source = createHmac('sha256', apiKey).update(ip).digest('hex')
      const reservation = await store.begin({ ...input, source })
      const encoder = new TextEncoder()
      const abort = new AbortController()
      const signal = AbortSignal.any([request.signal, abort.signal, AbortSignal.timeout(36_000)])
      const body = new ReadableStream<Uint8Array>({
        cancel() { abort.abort() },
        async start(controller) {
          const send = (event: object) => {
            if (!abort.signal.aborted) controller.enqueue(encoder.encode('data: ' + JSON.stringify(event) + '\n\n'))
          }
          if (reservation.replay) {
            send({ type: 'delta', text: reservation.replay.answer })
            send({ type: 'done' })
            controller.close()
            return
          }
          const { history, attempt } = reservation
          let text = '', saving = false
          try {
            for await (const event of streamDeepSeek({
              apiKey, knowledge, model: DEFAULT_MODEL, panel, question, signal,
              history: history.flatMap(row => [
                { role: 'user' as const, content: row.question },
                { role: 'assistant' as const, content: row.answer },
              ]),
            }, fetchImpl)) {
              text += event.text
              send(event)
            }
            signal.throwIfAborted()
            saving = true
            await store.finish(input, attempt, 'done', text)
            send({ type: 'done' })
          } catch (error) {
            const reason = error instanceof Error && /^DeepSeek HTTP \d{3}$/.test(error.message)
              ? error.message : signal.aborted ? 'interrupted' : 'invalid response'
            console.error(saving ? 'Chat storage error' : 'Chat model error', reason)
            try { await store.finish(input, attempt, 'interrupted', text) }
            catch { saving = true; console.error('Could not mark interrupted turn') }
            send({ type: 'error', error: saving ? '对话保存失败，请稍后重试。' : '这次回复中断了，请稍后重试。' })
          } finally {
            if (!abort.signal.aborted) controller.close()
          }
        },
      })
      return new Response(body, { headers: { ...headers, 'Content-Type': 'text/event-stream; charset=utf-8' } })
    } catch (error) {
      if (error instanceof ChatError)
        return Response.json({ error: error.message }, { status: error.status, headers })
      console.error('Chat request failed', error instanceof Error ? error.name : 'unknown')
      return Response.json({ error: '暂时无法保存对话，请稍后再试。' }, { status: 503, headers })
    }
  }
}
