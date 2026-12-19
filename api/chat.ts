import { readFile } from 'node:fs/promises'
import { createChatHandler } from '../lib/chat.js'
import { connect } from '../lib/storage.js'

async function setup(apiKey: string, url: string) {
  const docs = await Promise.all(['profile','internship','projects','opinions'].map(
    name => readFile('knowledge/' + name + '.md', 'utf8')))
  const knowledge = docs.join('\n\n').trim()
  if (knowledge.length > 20000) throw new Error('Knowledge size limit exceeded')
  return createChatHandler({ apiKey, pool: connect(url), knowledge })
}

let handler: ReturnType<typeof setup> | undefined
export async function POST(request: Request) {
  const { DEEPSEEK_API_KEY, DATABASE_URL } = process.env
  try {
    if (!DEEPSEEK_API_KEY || !DATABASE_URL) throw new Error('Missing configuration')
    handler ??= setup(DEEPSEEK_API_KEY, DATABASE_URL)
    const chat = await handler
    return chat(request)
  } catch {
    handler = undefined
    console.error('Chat configuration or knowledge files unavailable')
    return Response.json({ error: '对话服务暂时不可用，仍可浏览作品。' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } })
  }
}
