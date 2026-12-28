import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { networkInterfaces } from 'node:os'

const LONGEST_TEXT = 16_000
const LINES = 20_000
const SEATS = 32
const ROOMS = 10_000
const A_SECOND = 40
const SILENT_MS = 45_000
const KEPT_MS = 2 * 60 * 60_000

const text = (value, longest) => typeof value === 'string' && value.length > 0 && value.length <= longest

function frame(op, data) {
  const size = data.length
  const head = size < 126 ? [size] : size < 65_536 ? [126, size >> 8, size & 255] : [127, 0, 0, 0, 0, (size >>> 24) & 255, (size >>> 16) & 255, (size >>> 8) & 255, size & 255]
  return Buffer.concat([Buffer.from([128 | op, ...head]), data])
}

class Wire {
  constructor(socket, heard, closed) {
    this.socket = socket
    this.waiting = Buffer.alloc(0)
    this.parts = []
    this.heard = heard
    this.open = true
    socket.setNoDelay(true)
    socket.setTimeout(SILENT_MS, () => socket.destroy())
    socket.on('data', (data) => this.read(data))
    socket.on('error', () => {})
    socket.on('close', () => {
      this.open = false
      closed()
    })
  }

  send(value) {
    if (this.open) this.socket.write(frame(1, Buffer.from(JSON.stringify(value))))
  }

  close(code = 1000) {
    if (this.open) this.socket.end(frame(8, Buffer.from([code >> 8, code & 255])))
    this.open = false
  }

  read(data) {
    this.waiting = Buffer.concat([this.waiting, data])
    while (this.open && this.waiting.length >= 2) {
      const [first, second] = this.waiting
      let size = second & 127
      let at = 2
      if (size === 127) return this.close(1009)
      if (size === 126) {
        if (this.waiting.length < 4) return
        size = this.waiting.readUInt16BE(2)
        at = 4
      }
      if (!(second & 128) || first & 112) return this.close(1002)
      if (this.waiting.length < at + 4 + size) return
      const mask = this.waiting.subarray(at, at + 4)
      const body = Buffer.from(this.waiting.subarray(at + 4, at + 4 + size))
      for (let i = 0; i < size; i++) body[i] ^= mask[i & 3]
      this.waiting = this.waiting.subarray(at + 4 + size)
      this.take(first & 15, (first & 128) !== 0, body)
    }
  }

  take(op, whole, body) {
    if (op === 8) return this.close()
    if (op === 9) return void this.socket.write(frame(10, body))
    if (op === 10) return
    if (op > 1) return this.close(1003)
    this.parts.push(body)
    if (this.parts.reduce((sum, part) => sum + part.length, 0) > 4 * LONGEST_TEXT) return this.close(1009)
    if (!whole) return
    const words = Buffer.concat(this.parts).toString()
    this.parts = []
    let value
    try {
      value = JSON.parse(words)
    } catch {
      return this.close(1007)
    }
    if (value && typeof value === 'object') this.heard(value)
  }
}

export function openRooms() {
  const rooms = new Map()

  const tell = (room, value) => {
    for (const { wire } of room.seats.values()) wire?.send(value)
  }
  const here = (room) => tell(room, { here: [...room.seats.values()].filter(({ wire }) => wire).length })

  function join(wire, { join: code, id, room: known, after }) {
    const refuse = (refused) => {
      wire.send({ refused })
      wire.close()
      return null
    }
    if (!text(code, 64) || !text(id, 64)) return refuse('it needs a code')
    let room = rooms.get(code)
    if (!room) {
      if (rooms.size >= ROOMS) return refuse('the server has no space for another room')
      room = { id: randomUUID(), code, lines: [], seats: new Map(), empty: null }
      rooms.set(code, room)
    }
    let member = room.seats.get(id)
    if (!member) {
      if (room.seats.size >= SEATS) return refuse('the room is full')
      member = { seat: room.seats.size, wire: null, said: new Set() }
      room.seats.set(id, member)
    }
    clearTimeout(room.empty)
    const before = member.wire
    member.wire = wire
    if (before) {
      before.send({ refused: 'it is open somewhere else with the same seat' })
      before.close()
    }
    wire.send({ room: room.id, seat: member.seat })
    const from = known === room.id && Number.isInteger(after) && after > 0 ? after : 0
    for (const line of room.lines.slice(from)) wire.send(line)
    here(room)
    return { room, member }
  }

  function leave({ room, member }, wire) {
    if (member.wire !== wire) return
    member.wire = null
    here(room)
    if ([...room.seats.values()].some((each) => each.wire)) return
    room.empty = setTimeout(() => rooms.delete(room.code), KEPT_MS)
    room.empty.unref()
  }

  function say({ room, member }, wire, { say: body, k }) {
    if (!text(body, LONGEST_TEXT) || !text(k, 64)) return wire.close(1008)
    if (member.said.has(k)) return
    if (room.lines.length >= LINES) {
      wire.send({ refused: 'it has no space for more' })
      return wire.close()
    }
    member.said.add(k)
    const line = { n: room.lines.length + 1, seat: member.seat, body, k }
    room.lines.push(line)
    tell(room, line)
  }

  return {
    rooms,
    connect(socket) {
      let place = null
      let second = 0
      let count = 0
      const wire = new Wire(socket, (value) => {
        const now = Math.floor(Date.now() / 1000)
        count = now === second ? count + 1 : 1
        second = now
        if (count > A_SECOND) return wire.close(1008)
        if (value.ping) return wire.send({ pong: 1 })
        if (!place) place = value.join === undefined ? wire.close(1008) : join(wire, value)
        else if (value.say !== undefined) say(place, wire, value)
      }, () => place && leave(place, wire))
    },
  }
}

export function serveRooms(port, host = '0.0.0.0') {
  const rooms = openRooms()
  const server = createServer((_, response) => response.writeHead(200, { 'content-type': 'text/plain' }).end('Rooms are open.\n'))
  server.on('upgrade', ({ headers }, socket) => {
    const key = headers['sec-websocket-key']
    if (headers.upgrade?.toLowerCase() !== 'websocket' || !key) return socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    rooms.connect(socket)
  })
  return new Promise((done, fail) => {
    server.once('error', (error) => fail(error.code === 'EADDRINUSE' ? new Error(`Port ${port} is in use. Try --port ${port + 1}.`) : error))
    server.listen(port, host, () => done(server))
  })
}

export function addresses(port) {
  const near = Object.values(networkInterfaces()).flat().filter((each) => each?.family === 'IPv4' && !each.internal)
  return [`ws://localhost:${port}`, ...near.map(({ address }) => `ws://${address}:${port}`)]
}
