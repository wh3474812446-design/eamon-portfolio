import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_MODEL, streamDeepSeek } from '../lib/deepseek.js'

const input: Parameters<typeof streamDeepSeek>[0] = {
  apiKey: 'mock-private-key',
  model: DEFAULT_MODEL,
  knowledge: '',
  panel: 'profile',
  question: '介绍 Echo',
  history: [{ role: 'user', content: '你好' }, { role: 'assistant', content: '我是 Eamon。' }],
  allowNavigation: false,
  signal: new AbortController().signal,
}
const opening = { ...input, question: '打开 Echo', allowNavigation: true }
const chunk = (delta: object, finish_reason: string | null = null) =>
  'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\r\n\r\n'
const done = 'data: [DONE]\r\n\r\n'
const stop = chunk({}, 'stop') + done
const actionEnd = chunk({}, 'tool_calls') + done
const call = (args = '{"projectId":"echo"}', name = 'open_project') => ({
  index: 0, id: 'call_1', type: 'function', function: { name, arguments: args },
})
const tools = (...tool_calls: object[]) => chunk({ tool_calls })

async function collect(source: string | typeof fetch, request = input) {
  const mock = typeof source === 'string' ? async () => new Response(source) : source
  const result = []
  for await (const event of streamDeepSeek(request, mock)) result.push(event)
  return result
}

test('sends bounded non-thinking chat with history and no tools, streams only public text across UTF-8 splits', async () => {
  let endpoint = ''
  let options: RequestInit | undefined
  const bytes = new TextEncoder().encode(': keep-alive\r\n\r\n' +
    chunk({ role: 'assistant', content: '', reasoning_content: '隐藏内容' }) +
    chunk({ content: '你好' }) + chunk({ content: '，Echo' }) + stop)
  const split = bytes.indexOf(0xe4) + 1 // mid-character in 你
  const result = await collect(async (url, init) => {
    endpoint = String(url)
    options = init
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, split))
        controller.enqueue(bytes.slice(split))
        controller.close()
      },
    }))
  })
  assert.deepEqual(result, [{ type: 'delta', text: '你好' }, { type: 'delta', text: '，Echo' }])
  assert.equal(endpoint, 'https://api.deepseek.com/chat/completions')
  assert.equal(options?.method, 'POST')
  assert.equal(options?.signal, input.signal)
  assert.equal(new Headers(options?.headers).get('Authorization'), 'Bearer ' + input.apiKey)
  assert.equal(String(options?.body).includes(input.apiKey), false)
  const request = JSON.parse(String(options?.body))
  assert.equal(request.model, 'deepseek-flash')
  assert.equal(request.stream, true)
  assert.equal(request.max_tokens, 512)
  assert.deepEqual(request.thinking, { type: 'disabled' })
  assert.equal('tools' in request, false)
  assert.equal(request.messages[0].role, 'system')
  assert.match(request.messages[0].content, /演示原型/)
  assert.match(request.messages[0].content, /"panel":"profile","knowledge":""/)
  assert.deepEqual(request.messages.slice(1), [...input.history, { role: 'user', content: input.question }])
})

test('yields ordinary text before EOF and cancels upstream when the consumer stops', async () => {
  let cancelled = false
  const source = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(chunk({ content: '第一段' }))) },
    cancel() { cancelled = true },
  })
  const stream = streamDeepSeek(input, async () => new Response(source))
  assert.deepEqual(await stream.next(), { done: false, value: { type: 'delta', text: '第一段' } })
  await stream.return(undefined)
  assert.equal(cancelled, true)
})

test('accepts one split open_project call only after a clean end, also permits text-only clarification', async () => {
  let body = ''
  const result = await collect(async (_, init) => {
    body = String(init?.body)
    return new Response(tools(call('{ "project')) +
      tools({ index: 0, function: { arguments: 'Id" : "echo" }' } }) + actionEnd)
  }, opening)
  assert.deepEqual(result, [{ type: 'navigate', project: 'echo' }])
  const spec = JSON.parse(body).tools
  assert.equal(spec.length, 1)
  assert.equal(spec[0].function.name, 'open_project')
  assert.deepEqual(spec[0].function.parameters, {
    type: 'object', properties: { projectId: { type: 'string', enum: ['echo'] } },
    required: ['projectId'], additionalProperties: false,
  })
  assert.deepEqual(await collect(chunk({ content: '哪个项目？' }) + stop, opening),
    [{ type: 'delta', text: '哪个项目？' }])
})

test('never yields an unauthorized, ambiguous, mixed or incomplete action', async () => {
  const action = tools(call())
  const text = chunk({ content: '已打开' })
  await assert.rejects(collect(action + actionEnd, input), /Invalid DeepSeek response/)
  for (const source of [
    tools(call(undefined, 'open_url')) + actionEnd,
    ...['{}', 'null', '[]', '{"projectId":"x"}', '{"projectId":"echo","url":"x"}',
      '{"projectId":"x","projectId":"echo"}'].map(args => tools(call(args)) + actionEnd),
    tools(call(), call()) + actionEnd, tools({ ...call(), index: 1 }) + actionEnd,
    text + action + actionEnd, action + text + actionEnd, action + action + actionEnd,
    chunk({ content: '跳转', tool_calls: [call()] }) + actionEnd,
    action + stop, action + chunk({}, 'tool_calls'), action + done, actionEnd,
    action + chunk({}, 'tool_calls') + text + done,
  ]) {
    const stream = streamDeepSeek(opening, async () => new Response(source))
    await assert.rejects(stream.next(), /Invalid DeepSeek response|Incomplete DeepSeek stream/, source)
  }
})

test('requires valid completion, a nonempty reply and at most 2048 characters', async () => {
  const full = '好'.repeat(2048)
  const text = chunk({ content: full })
  assert.deepEqual(await collect(text + stop), [{ type: 'delta', text: full }])
  for (const source of [
    text + chunk({ content: '多' }) + stop, text + done, text + chunk({}, 'stop'),
    text + chunk({}, 'length') + done, text + chunk({}, 'content_filter') + done,
    stop, chunk({ content: ' ' }) + stop, chunk({ reasoning_content: '隐藏内容' }) + stop,
  ]) await assert.rejects(collect(source), /Invalid DeepSeek response|Incomplete DeepSeek stream/)
})

test('never forwards private response bodies, transport errors or malformed frames', async () => {
  const privateText = input.apiKey
  const sources: (string | typeof fetch)[] = [
    async () => new Response(privateText, { status: 401 }),
    async () => { throw new Error(privateText) },
    'data: ' + privateText + '\n\n', 'data: ' + JSON.stringify({ error: privateText }) + '\n\n',
    chunk({ content: privateText }) + stop,
  ]
  for (const source of sources) {
    await assert.rejects(collect(source), (error: Error) => {
      assert.doesNotMatch(error.message, /mock-private-key/)
      assert.match(error.message, /DeepSeek/)
      return true
    })
  }
  let requested = false
  await assert.rejects(collect(async () => {
    requested = true
    return new Response('')
  }, { ...input, signal: AbortSignal.abort(privateText) }), { name: 'AbortError' })
  assert.equal(requested, false)
})
