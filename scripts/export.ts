import { open } from 'node:fs/promises'
import { connect } from '../lib/storage.js'

const [, , path, session] = process.argv
if (!path?.endsWith('.jsonl') || (session && !/^[a-f0-9]{64}$/.test(session))) {
  throw new Error('npm run export -- <新的 .jsonl 文件路径> [会话摘要]')
}
if (!process.env.DATABASE_URL) throw new Error('请通过环境变量提供私有的 DATABASE_URL')
const pool = connect(process.env.DATABASE_URL)
try {
  const { rows } = await pool.query(`SELECT session_id, request_id, panel, question, answer, project,
    created_at, updated_at, status, attempt FROM eamon_turns
    WHERE ($1::text IS NULL OR session_id=$1) ORDER BY session_id, created_at, request_id`,
    [session ?? null])
  const file = await open(path, 'wx', 0o600)
  try {
    let count = 0
    for (const row of rows) {
      const { question, answer, created_at, updated_at, ...turn } = row
      await file.writeFile(JSON.stringify({ ...turn, role: 'user', time: created_at, content: question }) + '\n')
      await file.writeFile(JSON.stringify({ ...turn, role: 'assistant', time: updated_at, content: answer }) + '\n')
      count += 2
    }
    console.log('已导出 ' + count + ' 条消息。')
  } finally { await file.close() }
} finally { await pool.end() }
