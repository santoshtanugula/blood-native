import './hooks.mts'
import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import { connect, type AddressInfo, type Socket } from 'node:net'
import { test, type TestContext } from 'node:test'
import { serveRooms } from '../tools/rooms.mjs'

const { rooms } = await import('../src/room.ts')

type News = { kind: string; count?: number; body?: string }

async function serve(t: TestContext, port = 0) {
  const server: Server = await serveRooms(port, '127.0.0.1')
  const sockets = new Set<Socket>()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  const cut = () => { for (const socket of sockets) socket.destroy() }
  const stop = () => new Promise<void>((done) => {
    server.close(() => done())
    cut()
  })
  t.after(stop)
  const { port: at } = server.address() as AddressInfo
  return { cut, stop, port: at, url: `ws://127.0.0.1:${at}` }
}

function phone(t: TestContext, url: string, code = 'K7') {
  const kept = new Map<string, string>()
  const module = rooms({ get: (name) => kept.get(name), set: (name, value) => void kept.set(name, value) })
  const news: News[] = []
  let line = module.addListener('news', (each: News) => news.push(each), url, code)
  t.after(() => line.remove())
  return {
    news,
    said: () => news.slice(news.map(({ kind }) => kind).lastIndexOf('joined')).filter(({ kind }) => kind === 'said').map(({ count, body }) => `${count}: ${body}`),
    say: (body: string) => module.say(url, code, body),
    leave: () => line.remove(),
    open: () => { line = module.addListener('news', (each: News) => news.push(each), url, code) },
    module,
  }
}

async function until(right: () => boolean, ms = 6000) {
  const end = Date.now() + ms
  while (!right()) {
    if (Date.now() > end) throw new Error('This never happened')
    await new Promise((done) => setTimeout(done, 5))
  }
}

test('every phone hears the same in the same order', async (t) => {
  const { url } = await serve(t)
  const [ada, grace] = [phone(t, url), phone(t, url)]
  await until(() => ada.news.some(({ count, kind }) => kind === 'here' && count === 2))
  for (let i = 0; i < 15; i++) {
    ada.say(`a${i}`)
    grace.say(`g${i}`)
  }
  await until(() => ada.said().length === 30 && grace.said().length === 30)
  assert.deepEqual(ada.said(), grace.said())
  const mine = ada.said().filter((line) => line.includes('a')).map((line) => line.split(': ')[1])
  assert.deepEqual(mine, Array.from({ length: 15 }, (_, i) => `a${i}`))
  const seats = [ada, grace].map(({ news }) => news.find(({ kind }) => kind === 'joined')!.count)
  assert.deepEqual(seats.sort(), [0, 1])
})

test('a phone that comes later hears everything from the start', async (t) => {
  const { url } = await serve(t)
  const ada = phone(t, url)
  const long = 'ş🙂'.repeat(1500)
  ada.say('one')
  ada.say(long)
  await until(() => ada.said().length === 2)
  const grace = phone(t, url)
  await until(() => grace.said().length === 2)
  assert.deepEqual(grace.said(), ['0: one', `0: ${long}`])
  assert.deepEqual(grace.news[0], { kind: 'joined', count: 1 })
  assert.equal(phone(t, url, 'other').news.length, 0)
})

test('a lost connection comes back without a gap and without doubles', async (t) => {
  const { url, cut } = await serve(t)
  const [ada, grace] = [phone(t, url), phone(t, url)]
  ada.say('before')
  await until(() => grace.said().length === 1 && ada.said().length === 1)
  cut()
  await until(() => ada.news.at(-1)!.kind === 'away')
  ada.say('while away')
  await until(() => ada.said().length === 2 && grace.said().length === 2)
  assert.deepEqual(grace.said().map((line) => line.split(': ')[1]), ['before', 'while away'])
  assert.equal(ada.news.filter(({ kind }) => kind === 'joined').length, 1)
  assert.equal(ada.news.filter(({ kind }) => kind === 'away').length, 1)
})

test('a server that forgot the room starts it again', async (t) => {
  const first = await serve(t)
  const ada = phone(t, first.url)
  ada.say('old')
  await until(() => ada.said().length === 1)
  await first.stop()
  await serve(t, first.port)
  await until(() => ada.news.filter(({ kind }) => kind === 'joined').length === 2)
  assert.deepEqual(ada.said(), [])
})

test('leaving and coming back keeps the seat', async (t) => {
  const { url } = await serve(t)
  const [ada, grace] = [phone(t, url), phone(t, url)]
  await until(() => grace.news.some(({ kind, count }) => kind === 'here' && count === 2))
  const seat = grace.news[0].count
  assert.throws(() => grace.open(), /already open/)
  grace.leave()
  await until(() => ada.news.at(-1)!.count === 1)
  ada.say('are you there')
  grace.news.length = 0
  grace.open()
  await until(() => grace.said().length === 1)
  assert.deepEqual(grace.news[0], { kind: 'joined', count: seat })
})

test('a server that is not there is away, and an address that is none does not break the app', async (t) => {
  const nobody = phone(t, 'ws://127.0.0.1:9')
  await until(() => nobody.news.length === 1)
  assert.equal(nobody.news[0].kind, 'away')
  assert.equal(phone(t, 'nonsense').news[0].kind, 'away')
})

test('noise on the line closes that line only', async (t) => {
  const { url, port } = await serve(t)
  const ada = phone(t, url)
  await until(() => ada.news.length > 0)
  const noise = (words: Buffer | string) => new Promise<void>((done) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: a\r\n\r\n')
      socket.write(words)
    })
    socket.on('close', () => done()).on('error', () => {}).resume()
  })
  const masked = (words: string) => Buffer.concat([Buffer.from([129, 128 | words.length, 0, 0, 0, 0]), Buffer.from(words)])
  await Promise.all([noise('not a frame at all'), noise(masked('{"say":"x"}')), noise(masked('nonsense')), noise(masked('{"join":""}')), noise(Buffer.from([129, 255, 0, 0, 0, 0, 0, 0, 0, 0]))])
  ada.say('still here')
  await until(() => ada.said().length === 1)
})
