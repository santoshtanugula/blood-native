import './hooks.mts'
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'

const { Modules } = await import('../src/modules.ts')

class FakeRequest {
  static last: FakeRequest
  status = 0
  responseText = ''
  sent: unknown[] = []
  aborted = 0
  onprogress = () => {}
  onload = () => {}
  onerror = () => {}
  constructor() {
    FakeRequest.last = this
  }
  open(method: string, url: string) {
    this.sent.push(method, url)
  }
  setRequestHeader(name: string, value: string) {
    this.sent.push(name, value)
  }
  send(body?: string) {
    this.sent.push(body)
  }
  abort() {
    this.aborted++
    this.onerror()
  }
  come(status: number, text: string) {
    this.status = status
    this.responseText += text
    this.onprogress()
  }
}

function listening(t: TestContext) {
  const scope = globalThis as Record<string, unknown>
  const before = scope.XMLHttpRequest
  t.after(() => { scope.XMLHttpRequest = before })
  scope.XMLHttpRequest = FakeRequest
  const modules = new Modules({ name: 'a test', builtIn: () => undefined, find: () => undefined })
  const answers: unknown[][] = []
  const args = JSON.stringify(['https://example.com/chat', { method: 'POST', headers: { Accept: 'text/event-stream' }, body: '{}' }])
  const stop = modules.listen('http', 'stream', args, (...answer) => void answers.push(answer))
  return { answers, stop, request: FakeRequest.last }
}

test('a stream brings each new part once, and then its end', (t) => {
  const { answers, request } = listening(t)
  assert.deepEqual(request.sent, ['POST', 'https://example.com/chat', 'Accept', 'text/event-stream', '{}'])
  request.come(200, 'Hel')
  request.come(200, '')
  request.come(200, 'lo')
  request.responseText += ' Ada'
  request.onload()
  assert.deepEqual(answers, [[true, 200, 'Hel'], [true, 200, 'lo'], [true, 200, ' Ada'], [false, 200, '']])
})

test('an answer that is not good comes in one part, at the end', (t) => {
  const { answers, request } = listening(t)
  request.come(429, '{"error":')
  request.come(429, '"slow down"}')
  request.onload()
  assert.deepEqual(answers, [[false, 429, '{"error":"slow down"}']])
})

test('a lost connection ends a stream after the parts that came', (t) => {
  const { answers, request } = listening(t)
  request.come(200, 'Hel')
  request.onerror()
  request.come(200, 'lo')
  request.onerror()
  assert.deepEqual(answers, [[true, 200, 'Hel'], [false, 0, 'The connection was lost']])
})

test('a stopped stream says nothing more', (t) => {
  const { answers, stop, request } = listening(t)
  request.come(200, 'Hel')
  stop!()
  request.come(200, 'lo')
  assert.equal(request.aborted, 1)
  assert.deepEqual(answers, [[true, 200, 'Hel']])
})
