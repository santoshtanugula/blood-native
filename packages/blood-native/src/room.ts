import type { Module } from './modules'

const QUIET_MS = 12_000
const PATIENCE_MS = 8_000
const LONGEST_WAIT_MS = 8_000

type News = { kind: 'joined' | 'said' | 'here' | 'away'; count?: number; body?: string }
type Run = (news: News) => void

export interface Memory {
  get(name: string): string | null | undefined
  set(name: string, value: string): void
}

const letters = (): string => Math.random().toString(36).slice(2)

class Line {
  private socket: WebSocket | null = null
  private room = ''
  private last = 0
  private tries = 0
  private away = false
  private closed = false
  private retry: ReturnType<typeof setTimeout> | undefined
  private quiet: ReturnType<typeof setTimeout> | undefined
  private counter = 0
  private unsent: { say: string; k: string }[] = []
  private readonly start = letters()

  constructor(
    private readonly url: string,
    private readonly code: string,
    private readonly id: string,
    private readonly run: Run,
  ) {
    this.open()
  }

  say(body: string): void {
    const line = { say: body, k: `${this.start}${++this.counter}` }
    this.unsent.push(line)
    this.send(line)
  }

  close(): void {
    this.closed = true
    this.drop()
  }

  private open(): void {
    let socket: WebSocket
    try {
      socket = new WebSocket(this.url)
    } catch (error) {
      console.warn(`Blood Native: ${this.url} is not the address of a room server: ${(error as Error).message}`)
      this.lost(false)
      return
    }
    this.socket = socket
    this.listen(PATIENCE_MS, () => this.lost())
    socket.onopen = () => {
      if (socket === this.socket) this.send({ join: this.code, id: this.id, room: this.room, after: this.last })
    }
    socket.onmessage = ({ data }) => {
      if (socket === this.socket) this.read(JSON.parse(String(data)))
    }
    socket.onerror = () => {}
    socket.onclose = () => {
      if (socket === this.socket) this.lost()
    }
  }

  private read(news: any): void {
    this.listen(QUIET_MS, () => {
      this.send({ ping: 1 })
      this.listen(PATIENCE_MS, () => this.lost())
    })
    if (news.refused) {
      console.warn(`Blood Native: the room ${this.code} is closed for this phone: ${news.refused}`)
      this.lost(false)
      return
    }
    if (news.room !== undefined) {
      this.tries = 0
      this.away = false
      if (news.room !== this.room) {
        this.room = news.room
        this.last = 0
        this.run({ kind: 'joined', count: news.seat })
      }
      for (const line of this.unsent) this.send(line)
    }
    if (news.n > this.last) {
      this.last = news.n
      if (news.k) this.unsent = this.unsent.filter(({ k }) => k !== news.k)
      this.run({ kind: 'said', count: news.seat, body: news.body })
    }
    if (news.here !== undefined) this.run({ kind: 'here', count: news.here })
  }

  private send(value: unknown): void {
    if (this.socket?.readyState === 1) this.socket.send(JSON.stringify(value))
  }

  private listen(ms: number, late: () => void): void {
    clearTimeout(this.quiet)
    this.quiet = setTimeout(late, ms)
  }

  private lost(again = true): void {
    this.drop()
    if (!this.away) this.run({ kind: 'away' })
    this.away = true
    if (again && !this.closed) this.retry = setTimeout(() => this.open(), Math.min(LONGEST_WAIT_MS, 500 * 2 ** this.tries++))
  }

  private drop(): void {
    clearTimeout(this.retry)
    clearTimeout(this.quiet)
    const socket = this.socket
    this.socket = null
    socket?.close()
  }
}

export function rooms(memory: Memory): Module {
  const lines = new Map<string, Line>()
  const at = (url: string, code: string): string => JSON.stringify([url, code])
  const me = (): string => {
    const known = memory.get('room:me')
    if (known) return known
    const id = letters() + letters()
    memory.set('room:me', id)
    return id
  }
  return {
    addListener(_: string, run: Run, url: string, code: string) {
      const key = at(url, code)
      if (lines.has(key)) throw new Error(`The room ${code} is already open. Draw v.room once and keep its news in the state.`)
      const line = new Line(url, code, me(), run)
      lines.set(key, line)
      return {
        remove() {
          line.close()
          lines.delete(key)
        },
      }
    },
    say(url: string, code: string, body: string) {
      const line = lines.get(at(url, code))
      if (!line) console.warn(`Blood Native: nothing was said in the room ${code}, because v.room is not drawn.`)
      line?.say(body)
    },
  }
}
