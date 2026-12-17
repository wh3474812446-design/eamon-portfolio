import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import { Pool } from 'pg'

const database = URL.parse(process.env.TEST_DATABASE_URL ?? '')
const integration = database?.hostname === '127.0.0.1' && ['postgres:', 'postgresql:'].includes(database.protocol)
  ? test : test.skip

const frame = (delta: object, finish_reason: string | null = null) =>
  'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\n\n'
const end = 'data: [DONE]\n\n'
const answer = '我是 Eamon。'
const textStream = frame({ content: '我是 ' }) + frame({ content: 'Eamon。' }) + frame({}, 'stop') + end
const navigationStream = frame({ tool_calls: [{
  index: 0, id: 'call_1', type: 'function',
  function: { name: 'open_project', arguments: '{"projectId":"echo"}' },
}] }) + frame({}, 'tool_calls') + end

function turn(question = '你是谁？', sessionId = randomUUID()) {
  return { sessionId, requestId: randomUUID(), question, panel: 'gallery' }
}

type ModelRequest = { messages: { role: string; content: string }[]; tools?: unknown[] }

async function setup(t: TestContext, respond: (call: number) => string | Promise<string> = () => textStream) {
  const { createChatHandler } = await import('../lib/chat.js')
  assert.equal(database?.hostname, '127.0.0.1')
  const schema = 'chat_test_' + randomUUID().replaceAll('-', '')
  // Pass the host and search path explicitly so URL parameters cannot override either.
  const pool = new Pool({
    host: '127.0.0.1', port: Number(database.port || 5432),
    user: decodeURIComponent(database.username), password: decodeURIComponent(database.password),
    database: decodeURIComponent(database.pathname.slice(1)),
    options: '-c search_path=' + schema, connectionTimeoutMillis: 3000,
  })
  let created = false
  t.after(async () => {
    try {
      if (created) await pool.query('DROP SCHEMA ' + schema + ' CASCADE')
    } finally {
      await pool.end()
    }
  })
  await pool.query('CREATE SCHEMA ' + schema)
  created = true
  const calls: ModelRequest[] = []
  const handler = createChatHandler({
    pool, apiKey: 'mock-private-key', knowledge: '这里是测试资料。',
    fetchImpl: async (_, init) => {
      calls.push(JSON.parse(String(init?.body)))
      return new Response(await respond(calls.length))
    },
  })
  const post = (body: object, source = 1) => handler(new Request('https://eamon.test/api/chat', {
    method: 'POST', body: JSON.stringify(body),
    headers: {
      'Content-Type': 'application/json', Origin: 'https://eamon.test',
      'x-vercel-forwarded-for': '192.0.2.' + source,
    },
  }))
  const rows = async () => (await pool.query(
    'SELECT session_id, request_id, question, answer, status FROM eamon_turns',
  )).rows
  return { calls, post, rows }
}

async function events(response: Response) {
  const body = await response.text()
  assert.equal(response.status, 200, body)
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/)
  const parts = body.split(/\r?\n\r?\n/)
  assert.equal(parts.pop(), '', 'SSE ended inside a frame')
  return parts.filter(part => !part.startsWith(':')).map(part => {
    assert.match(part, /^data:/)
    return JSON.parse(part.slice(5))
  })
}

async function expectAnswer(response: Response, project: 'echo' | null = null) {
  const stream = await events(response)
  assert.deepEqual(stream.pop(), { type: 'done', project })
  for (const event of stream) assert.equal(event.type, 'delta')
  assert.equal(stream.map(event => event.text).join(''), answer)
}

async function expectError(response: Response, ...statuses: number[]) {
  assert.ok(statuses.includes(response.status), 'Unexpected HTTP ' + response.status)
  const body = await response.json()
  assert.deepEqual(Object.keys(body), ['error'])
  assert.match(body.error, /\p{Script=Han}/u)
}

integration('rejects invalid IDs and oversized questions before calling the model or saving a turn', async t => {
  const { post, calls, rows } = await setup(t)
  await expectError(await post({ ...turn(), sessionId: 'bad' }), 400)
  await expectError(await post({ ...turn(), requestId: 'bad' }), 400)
  await expectError(await post(turn('问'.repeat(2000))), 400, 413)
  await expectError(await post(turn('问'.repeat(301))), 413)
  await expectError(await post({ ...turn(), panel: 'missing' }), 400)
  assert.equal(calls.length, 0)
  await expectAnswer(await post(turn('问'.repeat(300))))
  assert.equal((await rows()).length, 1)
})

integration('cannot navigate on negation or on a stale reference after a topic change', async t => {
  const { post, calls } = await setup(t)
  const session = randomUUID()
  await expectAnswer(await post(turn('先不要打开 Echo', session)), 'echo')
  await expectAnswer(await post(turn('你的实习经历呢？', session)))
  await expectAnswer(await post(turn('打开那个项目', session)))
  assert.ok(calls.every(call => !call.tools))
})

integration('streams and saves an answer, then supplies only the current session history', async t => {
  const { post, calls, rows } = await setup(t)
  const first = turn()
  await expectAnswer(await post(first))
  assert.deepEqual(await rows(), [{
    session_id: createHash('sha256').update(first.sessionId).digest('hex'), request_id: first.requestId, question: first.question, answer, status: 'done',
  }])
  const outsider = turn('你喜欢什么？')
  const followup = turn('可以介绍一下 Echo 吗？', first.sessionId)
  await expectAnswer(await post(outsider))
  await expectAnswer(await post(followup), 'echo')
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[1].messages.slice(1), [{ role: 'user', content: outsider.question }])
  assert.deepEqual(calls[2].messages.slice(1), [
    { role: 'user', content: first.question }, { role: 'assistant', content: answer },
    { role: 'user', content: followup.question },
  ])
  assert.equal(calls[2].tools, undefined)
})

integration('waits for a navigation receipt and applies it just once per request', async t => {
  const { post, calls, rows } = await setup(t, () => navigationStream)
  for (const [index, navigationResult] of ['opened', 'busy', 'failed', 'changed'].entries()) {
    const input = turn('打开 Echo')
    const { sessionId, requestId } = input
    assert.deepEqual(await events(await post(input, index + 1)), [{ type: 'navigate', project: 'echo' }])
    const saved = async () => (await rows()).find(row => row.request_id === requestId)
    assert.equal((await saved()).status, 'navigating')
    const receipt = { sessionId, requestId, navigationResult }
    const response = await post(receipt, index + 1)
    assert.equal(response.status, 200)
    const result = await response.json()
    assert.equal(result.project, 'echo')
    assert.match(result.text, /\p{Script=Han}/u)
    const duplicate = await post(receipt, index + 1)
    assert.equal(duplicate.status, 200)
    assert.deepEqual(await duplicate.json(), result)
    assert.deepEqual(await saved(), {
      session_id: createHash('sha256').update(sessionId).digest('hex'), request_id: requestId, question: input.question, answer: result.text, status: 'done',
    })
  }
  assert.equal(calls.length, 4)
  assert.equal((await rows()).length, 4)
})

integration('retries a truncated stream under the same ID without remembering its partial text', async t => {
  const { post, calls, rows } = await setup(t, call => call === 1 ? frame({ content: '未完成' }) : textStream)
  const input = turn()
  const stream = await events(await post(input))
  const failure = stream.pop()
  assert.equal(failure.type, 'error')
  assert.match(failure.error, /\p{Script=Han}/u)
  assert.deepEqual(stream, [{ type: 'delta', text: '未完成' }])
  assert.equal((await rows())[0].status, 'interrupted')
  await expectAnswer(await post(input))
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1].messages.slice(1), [{ role: 'user', content: input.question }])
  assert.deepEqual(await rows(), [{
    session_id: createHash('sha256').update(input.sessionId).digest('hex'), request_id: input.requestId, question: input.question, answer, status: 'done',
  }])
})

integration('charges one slot for concurrent retries and enforces the daily limit across sessions',
  { timeout: 20_000 }, async t => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const { post, calls, rows } = await setup(t, async call => {
      if (call === 1) await gate
      return textStream
    })
    const input = turn()
    const first = await post(input)
    try {
      assert.equal((await rows())[0].status, 'writing')
      await expectError(await post(input), 409)
    } finally {
      release()
    }
    await expectAnswer(first)
    await expectAnswer(await post(input))
    assert.equal(calls.length, 1)
    assert.equal((await rows()).length, 1)

    for (let i = 2; i <= 29; i++) await expectAnswer(await post(turn(), i))
    // With one slot left, two distinct users must not both get through.
    const last = await Promise.all([post(turn(), 30), post(turn(), 31)])
    last.sort((a, b) => a.status - b.status)
    await expectAnswer(last[0])
    await expectError(last[1], 429)
    assert.equal(calls.length, 30)
    assert.equal((await rows()).length, 30)
  })
