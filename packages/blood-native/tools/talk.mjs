import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openChanges } from './change.mjs'
import { onPath } from './toolchain.mjs'
import { listen, readConfig, serveWeb } from './web.mjs'

const page = fileURLToPath(new URL('../web/talk.html', import.meta.url))
const LONGEST = 5 * 60_000

const WRITERS = [
  { name: 'Claude Code', program: 'claude', args: ['-p', '--output-format', 'text', '--tools', '', '--strict-mcp-config', '--no-session-persistence'] },
  { name: 'Codex', program: 'codex', args: ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '-'] },
]

export function findWriter(command) {
  if (command) return { name: basename(command.trim().split(/\s+/)[0]), program: command, args: [], shell: true }
  const found = WRITERS.find(({ program }) => onPath(program))
  if (!found) throw new Error('talk needs an AI on this computer that writes the code. Install Claude Code or Codex and sign in, or name another one: --with "<command>". It gets the question as its input and prints the answer.')
  return found
}

export function askWith({ name, program, args, shell = false }) {
  return (prompt, signal) => new Promise((done, fail) => {
    const cwd = mkdtempSync(join(tmpdir(), 'blood-native-talk-'))
    const child = spawn(program, args, { cwd, shell, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] })
    let answer = ''
    let trouble = ''
    let late = false
    const stop = () => {
      try {
        if (process.platform === 'win32') child.kill()
        else process.kill(-child.pid)
      } catch {}
    }
    const timer = setTimeout(() => {
      late = true
      stop()
    }, LONGEST)
    const end = (error) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      rmSync(cwd, { recursive: true, force: true })
      if (error) fail(error)
      else done(answer)
    }
    signal.addEventListener('abort', stop)
    child.stdout.setEncoding('utf8').on('data', (text) => { answer += text })
    child.stderr.setEncoding('utf8').on('data', (text) => { trouble += text })
    child.stdin.on('error', () => {})
    child.on('error', (error) => end(new Error(`${name} did not start: ${error.message}`)))
    child.on('close', (code) => {
      if (late) return end(new Error(`${name} did not answer in ${LONGEST / 60_000} minutes.`))
      if (code === 0) return end()
      end(new Error(`${name} stopped with a problem: ${(trouble.trim() || answer.trim() || `code ${code}`).slice(-600)}`))
    })
    child.stdin.end(prompt)
  })
}

export async function serveTalk(project, { port, ask, writer }, say) {
  const listeners = new Set()
  const event = (view) => `data: ${JSON.stringify(view)}\n\n`
  const changes = openChanges(project, ask, (view) => {
    for (const listener of listeners) listener.write(event(view))
  })
  const app = await serveWeb(project, port + 1, say)
  const { name } = readConfig(project)
  const facts = JSON.stringify({ app: typeof name === 'string' ? name : basename(project.root), writer, port: port + 1 }).replace(/</g, '\\u003c')
  const own = new Set([`localhost:${port}`, `127.0.0.1:${port}`])

  const actions = {
    '/say': ({ words }) => {
      if (typeof words !== 'string' || !words.trim() || words.length > 4000) return false
      void changes.say(words.trim())
      return true
    },
    '/stop': () => changes.stop(),
    '/undo': () => changes.undo(),
    '/keep': () => changes.decide(true),
    '/leave': () => changes.decide(false),
  }

  const server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url, 'http://localhost')
    const send = (status, type, body) => response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' }).end(body)
    if (!own.has(request.headers.host)) return send(403, 'text/plain', 'Open this page on the computer it runs on.')
    if (request.method === 'GET' && pathname === '/') return send(200, 'text/html; charset=utf-8', readFileSync(page, 'utf8').replace('%FACTS%', () => facts))
    if (request.method === 'GET' && pathname === '/events') {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      response.write(event(changes.view()))
      listeners.add(response)
      request.on('close', () => listeners.delete(response))
      return
    }
    const action = request.method === 'POST' && Object.hasOwn(actions, pathname) ? actions[pathname] : null
    if (!action) return send(404, 'text/plain', 'Not found')
    if (request.headers.origin !== `http://${request.headers.host}`) return send(403, 'text/plain', 'Only the page itself can ask for changes.')
    let body = ''
    for await (const part of request.setEncoding('utf8')) {
      body += part
      if (body.length > 20_000) return send(413, 'text/plain', 'Too long')
    }
    let values
    try {
      values = JSON.parse(body || '{}') ?? {}
    } catch {
      return send(400, 'text/plain', 'Not JSON')
    }
    send(action(values) === false ? 409 : 200, 'application/json', '{}')
  })
  try {
    await listen(server, port)
  } catch (error) {
    app.close()
    throw error
  }
  server.once('close', () => {
    changes.stop()
    app.close()
    app.closeAllConnections()
  })
  return server
}
