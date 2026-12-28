import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { applyEdits, openChanges, readAnswer } from '../tools/change.mjs'
import { openProject, repository } from '../tools/project.mjs'
import { askWith, serveTalk } from '../tools/talk.mjs'

const APP = `namespace app

@derive(std.Json)
pub struct State { cups: i32 = 0 }

@derive(Eq)
pub enum Msg { Pour }

pub fn on(mut s: State, move msg: Msg, mut cmds: native.Cmds<Msg>) {
    match move msg {
        .Pour => s.cups += 1
    }
}

pub fn draw(s: State, mut v: native.View<Msg>) {
    v.text("cups", "\${s.cups} cups", native.Style { font_size: 20.0 })
    v.button("pour", "Pour", .Pour, native.Style {})
}
`

const TEST = `namespace app

test "pouring counts" {
    let t = native.Test.open<State, Msg>(State {}, draw, on)
    t.tap("pour")
    assert t.text("cups") == "1 cups"
}
`

const edit = (before: string, after: string, name = 'src/main.blood') => `FILE ${name}\n<<<<<<< OLD\n${before}=======\n${after}>>>>>>> NEW\n`
const line = '    v.text("cups", "${s.cups} cups", native.Style { font_size: 20.0 })\n'
const bigger = `The number is bigger.\n\n${edit(line, line.replace('20.0', '40.0'))}`
const mugs = `It counts mugs.\n\n${edit(line, line.replace(' cups"', ' mugs"'))}\n${edit('    assert t.text("cups") == "1 cups"\n', '    assert t.text("cups") == "1 mugs"\n', 'src/main_tests.blood')}`

function app(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bn-talk-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  cpSync(join(repository, 'examples/counter/src'), join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'tea' }))
  writeFileSync(join(root, 'src/main.blood'), APP)
  writeFileSync(join(root, 'src/main_tests.blood'), TEST)
  return { project: openProject(root), read: (name = 'main.blood') => readFileSync(join(root, 'src', name), 'utf8'), write: (text: string) => writeFileSync(join(root, 'src/main.blood'), text) }
}

function answers(...texts: string[]) {
  const asked: string[] = []
  const ask = async (prompt: string) => {
    asked.push(prompt)
    return texts.shift() ?? ''
  }
  return { ask, asked }
}

test('a wish changes the app, and undo brings it back', async (t) => {
  const { project, read } = app(t)
  const { ask, asked } = answers(bigger)
  const phases: string[] = []
  const changes = openChanges(project, ask, ({ phase }: { phase: string }) => phases.push(phase))
  await changes.say('make the number bigger')
  assert.equal(read(), APP.replace('20.0', '40.0'))
  assert.equal(changes.view().said, 'The number is bigger.')
  assert.deepEqual([...new Set(phases)], ['writing', 'testing', 'ready'])
  assert.match(asked[0], /make the number bigger/)
  assert.ok(asked[0].includes(APP))
  assert.ok(openChanges(project, ask).undo())
  assert.equal(read(), APP)
})

test('an answer that does not build goes back with the reason, and the app waits', async (t) => {
  const { project, read } = app(t)
  const seen: string[] = []
  const texts = [bigger.replace('40.0', 'huge'), 'Bigger.\n\n' + edit('    v.text("cup")\n', ''), bigger]
  const changes = openChanges(project, async (prompt: string) => {
    seen.push(prompt)
    assert.equal(read(), APP)
    return texts.shift()!
  })
  await changes.say('bigger')
  assert.equal(seen.length, 3)
  assert.match(seen[1], /It was not used:[^]*huge/)
  assert.match(seen[2], /These lines are not in src\/main\.blood/)
  assert.equal(read(), APP.replace('20.0', '40.0'))
})

test('after three bad answers the app is as it was', async (t) => {
  const { project, read } = app(t)
  const bad = `More.\n\n${edit('        .Pour => s.cups += 1\n', '        .Pour => s.cups += 2\n')}`
  const changes = openChanges(project, answers(bad, bad, bad, bigger).ask)
  await changes.say('pour better')
  assert.equal(read(), APP)
  assert.match(changes.view().problem, /as it was/)
  assert.match(changes.view().detail, /pouring counts/)
  assert.equal(changes.view().log.length, 0)
})

test('a wish against an old test is a question first', async (t) => {
  const { project, read } = app(t)
  const changes = openChanges(project, answers(mugs, mugs).ask)
  await changes.say('call them mugs')
  assert.equal(changes.view().phase, 'asking')
  assert.deepEqual(changes.view().tests, ['pouring counts'])
  assert.equal(read(), APP)
  changes.decide(false)
  assert.equal(read(), APP)
  await changes.say('call them mugs')
  changes.decide(true)
  assert.match(read(), /mugs/)
  assert.match(read('main_tests.blood'), /1 mugs/)
  changes.undo()
  assert.equal(read(), APP)
  assert.equal(read('main_tests.blood'), TEST)
})

test('a test that failed before does not stop a wish', async (t) => {
  const { project, read, write } = app(t)
  write(APP.replace('+= 1', '+= 3'))
  await openChanges(project, answers(bigger).ask).say('bigger')
  assert.match(read(), /40\.0/)
})

test('work in the editor is never written over', async (t) => {
  const { project, read, write } = app(t)
  const mine = `${APP}\nconst MINE: i32 = 1\n`
  const changes = openChanges(project, async () => {
    write(mine)
    return bigger
  })
  await changes.say('bigger')
  assert.equal(read(), mine)
  assert.match(changes.view().problem, /somewhere else/)

  write(APP)
  const other = openChanges(project, answers(bigger).ask)
  await other.say('bigger')
  write(mine)
  assert.equal(other.undo(), false)
  assert.equal(read(), mine)
})

test('stop leaves the app alone', async (t) => {
  const { project, read } = app(t)
  const changes = openChanges(project, async () => {
    changes.stop()
    return bigger
  })
  await changes.say('bigger')
  assert.equal(read(), APP)
  assert.match(changes.view().said, /Stopped/)
})

test('only Blood files of the app can change', () => {
  const files = { 'src/main.blood': 'one\r\ntwo\r\n' }
  for (const name of ['../main.blood', 'src/../../x.blood', 'src/package.blood', 'index.js', 'src/.x.blood', 'other/main.blood', '/src/main.blood']) {
    assert.throws(() => applyEdits(files, [{ name, before: '', after: 'x' }], 'src'), /can't be changed/)
  }
  assert.throws(() => applyEdits(files, [{ name: 'src/main.blood', before: '', after: 'x' }], 'src'), /already/)
  assert.deepEqual(applyEdits(files, [{ name: 'src/main.blood', before: 'two\n', after: 'three\n' }], 'src'), { 'src/main.blood': 'one\r\nthree\r\n' })
})

test('an answer in a code fence, and one without edits', () => {
  const fenced = readAnswer(`It is blue.\n\n\`\`\`\n${edit('a\n', 'b\n')}\`\`\`\n`)
  assert.deepEqual(fenced, { said: 'It is blue.', edits: [{ name: 'src/main.blood', before: 'a\n', after: 'b\n' }], broken: false })
  assert.deepEqual(readAnswer('That needs a camera.'), { said: 'That needs a camera.', edits: [], broken: false })
  assert.equal(readAnswer('Blue.\n\nFILE src/main.blood\nnothing').broken, true)
})

test('a writer is a command, and its trouble is told', async () => {
  const node = (code: string) => askWith({ name: 'Ada', program: process.execPath, args: ['-e', code] })
  const never = new AbortController().signal
  assert.equal(await node('process.stdin.pipe(process.stdout)')('çay', never), 'çay')
  await assert.rejects(node('console.error("sign in first"); process.exit(1)')('', never), /Ada stopped with a problem: sign in first/)
  const stop = new AbortController()
  setTimeout(() => stop.abort(), 100)
  await assert.rejects(node('setInterval(() => {}, 1000)')('', stop.signal), /Ada stopped/)
})

test('only the page on this computer can ask for a change', async (t) => {
  const { project, read } = app(t)
  const port = 20_000 + (process.pid % 20_000)
  const { ask, asked } = answers(bigger)
  const server = await serveTalk(project, { port, ask, writer: 'Ada' }, () => {})
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  assert.equal((server.address() as AddressInfo).address, '127.0.0.1')
  const call = (headers: Record<string, string>, path = '/say', method = 'POST') => new Promise<number>((done, fail) => {
    const call = request({ port, host: '127.0.0.1', path, method, headers }, (response) => done((response.resume(), response.statusCode!)))
    call.on('error', fail).end(method === 'POST' ? JSON.stringify({ words: 'bigger' }) : undefined)
  })
  const host = `localhost:${port}`
  assert.equal(await call({ host }), 403)
  assert.equal(await call({ host, origin: 'https://example.com' }), 403)
  assert.equal(await call({ host: 'example.com', origin: 'http://example.com' }), 403)
  assert.equal(await call({ host: 'example.com' }, '/', 'GET'), 403)
  assert.equal(asked.length, 0)
  assert.equal(await call({ host }, '/', 'GET'), 200)
  assert.equal(await call({ host, origin: `http://${host}` }), 200)
  for (let turn = 0; turn < 200 && read() === APP; turn++) await new Promise((done) => setTimeout(done, 100))
  assert.match(read(), /40\.0/)
  assert.ok(existsSync(join(project.work, 'changes.json')))
})
