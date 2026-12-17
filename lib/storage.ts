import { createHash } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'

export const digest = (value: string) => createHash('sha256').update(value).digest('hex')

export function connect(url: string) {
  const db = new URL(url)
  if (!['localhost', '127.0.0.1', '[::1]'].includes(db.hostname)) {
    db.searchParams.set('sslmode', 'verify-full')
  }
  const pool = new Pool({ connectionString: db.href, max: 3, idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 6_000, query_timeout: 8_000, allowExitOnIdle: true })
  pool.on('error', () => console.error('PostgreSQL idle connection error'))
  return pool
}

export class ChatError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

export type Identity = { session: string, id: string }
type Turn = Identity & { question: string, panel: string, source: string }
type Stored = {
  question: string, panel: string, answer: string, project: 'echo' | null,
  status: 'writing' | 'done' | 'interrupted' | 'navigating'
}

const schema = `
CREATE TABLE IF NOT EXISTS eamon_turns (
  session_id text NOT NULL, request_id uuid NOT NULL, panel text NOT NULL,
  question text NOT NULL, answer text NOT NULL DEFAULT '',
  project text, status text NOT NULL CHECK (status IN ('writing','done','interrupted','navigating')),
  attempt integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, request_id)
);
CREATE INDEX IF NOT EXISTS eamon_history ON eamon_turns (session_id, created_at DESC);
CREATE TABLE IF NOT EXISTS eamon_quota (
  bucket text PRIMARY KEY, used integer NOT NULL, expires_at timestamptz NOT NULL
);`

async function transaction<T>(pool: Pool, run: (db: PoolClient) => Promise<T>) {
  const db = await pool.connect()
  let destroy = false
  try {
    await db.query('BEGIN')
    const result = await run(db)
    await db.query('COMMIT')
    return result
  } catch (error) {
    try { await db.query('ROLLBACK') }
    catch { destroy = true; console.error('PostgreSQL rollback failed') }
    throw error
  } finally { db.release(destroy) }
}

// 额度在发起请求前扣除。并发写入同一行由 PostgreSQL 串行检查，模型失败也计次。
async function reserve(db: PoolClient, turn: Turn) {
  const { rows: [clock] } = await db.query(`SELECT
    (now() AT TIME ZONE 'Asia/Shanghai')::date::text AS day,
    floor(extract(epoch FROM now()) / 60)::bigint AS minute`)
  await db.query('DELETE FROM eamon_quota WHERE expires_at < now()')
  for (const [bucket, limit, expiry] of [
    ['day:' + clock.day, 30, '25 hours'],
    ['source:' + clock.minute + ':' + turn.source, 8, '2 minutes'],
    ['session:' + clock.minute + ':' + turn.session, 6, '2 minutes'],
  ] as const) {
    const result = await db.query(`
      INSERT INTO eamon_quota AS q (bucket, used, expires_at) VALUES ($1,1,now()+$3::interval)
      ON CONFLICT (bucket) DO UPDATE SET used=q.used+1 WHERE q.used < $2`, [bucket, limit, expiry])
    if (!result.rowCount) throw new ChatError(429, limit === 30
      ? '今天的对话额度已用完，明天再来吧。' : '提问太快了，请稍后再试。')
  }
}

export function storage(pool: Pool) {
  let ready: Promise<void> | undefined
  function init() {
    // 多个冷启动同时到达时，避免竞争创建同名表。
    ready ??= transaction(pool, async db => {
      await db.query("SELECT pg_advisory_xact_lock(hashtext('eamon-schema-v1'))")
      await db.query(schema)
    }).catch(error => { ready = undefined; throw error })
    return ready
  }

  async function begin(turn: Turn) {
    await init()
    return transaction(pool, async db => {
      const { session, id, question, panel } = turn
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 1))', [session])
      const { rows: [prior] } = await db.query<Stored & { stale: boolean }>(
        `SELECT *, updated_at < now()-interval '90 seconds' AS stale FROM eamon_turns
         WHERE session_id=$1 AND request_id=$2 FOR UPDATE`, [session, id])
      if (prior) {
        if (prior.question !== question || prior.panel !== panel)
          throw new ChatError(409, '请求编号重复，请重新提问。')
        if (prior.status === 'writing' && !prior.stale)
          throw new ChatError(409, '这条问题还在回答中，请稍后重试。')
        if (prior.status === 'done' || prior.status === 'navigating')
          return { replay: prior } as const
      }
      await reserve(db, turn)
      const { rows: [current] } = await db.query<{ attempt: number }>(`
        INSERT INTO eamon_turns AS t (session_id,request_id,question,panel,status)
        VALUES ($1,$2,$3,$4,'writing')
        ON CONFLICT (session_id,request_id) DO UPDATE
        SET status='writing', answer='', project=NULL, updated_at=now(), attempt=t.attempt+1
        RETURNING attempt`, [session, id, question, panel])
      const { rows } = await db.query<Stored>(`
        SELECT question, answer, project FROM eamon_turns
        WHERE session_id=$1 AND status='done' ORDER BY created_at DESC LIMIT 6`, [session])
      return { attempt: current.attempt, history: rows.reverse() } as const
    })
  }

  async function finish(key: Identity, attempt: number, status: Exclude<Stored['status'],'writing'>,
                        answer: string, project: 'echo' | null) {
    const result = await pool.query(`
      UPDATE eamon_turns SET status=$4,answer=$5,project=$6,updated_at=now()
      WHERE session_id=$1 AND request_id=$2 AND attempt=$3 AND status='writing'`,
      [key.session, key.id, attempt, status, answer, project])
    if (result.rowCount !== 1) throw new Error('Turn could not be finalized')
  }

  async function acknowledge(key: Identity, text: string) {
    await init()
    const args = [key.session, key.id]
    const updated = await pool.query(`UPDATE eamon_turns SET status='done',answer=$3,updated_at=now()
      WHERE session_id=$1 AND request_id=$2 AND status='navigating' AND project='echo'
      RETURNING answer`, [...args, text])
    if (updated.rowCount) return text
    const { rows } = await pool.query(`SELECT answer FROM eamon_turns
      WHERE session_id=$1 AND request_id=$2 AND status='done' AND project='echo'`, args)
    if (!rows.length) throw new ChatError(409, '没有待确认的导览。')
    return rows[0].answer as string
  }
  return { begin, finish, acknowledge }
}
