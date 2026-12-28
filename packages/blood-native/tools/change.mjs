import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BloodError, blood, buildWasm, replaceFile } from './compile.mjs'
import { bloodFiles, inRepository, libraryRoot, openProject, repository, syncProject } from './project.mjs'
import { describeTests } from './test.mjs'

const own = fileURLToPath(new URL('..', import.meta.url))
const ROUNDS = 3
const TESTS = /_tests\.blood$/
const INSIDE = /^(runtime|tree|wire|record|capture|names|props|spots|id|shared|events|package)/
const EDIT = /^<{7} OLD\n([^]*?)^={7}\n([^]*?)^>{7} NEW$/gm

const plain = (text) => text.replace(/\r\n/g, '\n')

export function readApp(project) {
  const files = {}
  for (const path of bloodFiles(project.app)) files[relative(project.root, path).split(sep).join('/')] = readFileSync(path, 'utf8')
  return files
}

function library() {
  const shown = /^(?:@derive[^\n]*\n)?pub (?:struct|enum)[^\n]*\{\n[^]*?^\}|^pub (?:fn|const|struct|enum)[^\n]*/gm
  return bloodFiles(libraryRoot())
    .filter((path) => !TESTS.test(path) && !INSIDE.test(relative(libraryRoot(), path)))
    .flatMap((path) => plain(readFileSync(path, 'utf8')).match(shown) ?? [])
    .map((text) => text.replace(/ \{$/, ''))
    .join('\n')
}

function lessons(project) {
  const places = [project.root, join(inRepository ? repository : own, 'template')]
  const path = places.map((folder) => join(folder, 'AGENTS.md')).find((path) => existsSync(path))
  return readFileSync(path, 'utf8').replace(/^## Commands\n[^]*?(?=^## )/m, '')
}

export function writePrompt(project, files, words, { log = [], answer = '', problem = '' } = {}) {
  const folder = project.options.app
  const parts = [
    `You change a small app while its owner looks at it. They say what they want in plain words, and often don't read code. The words can come from speech recognition, so read a word that makes no sense as the word that sounds like it.

Make the smallest change that does all of what they ask, and keep the rest of the app as it is. Fit the look of the app: its colors, its spacing, its words. Text must stay readable on its background, in light and dark mode, and everything must fit on a small phone. New fields of State need a default value, because the running app keeps its state.

Answer in exactly this form. First one short sentence for the owner that says what is different now, without words from programming. Then the edits:

FILE ${folder}/main.blood
<<<<<<< OLD
lines that are in the file now, copied exactly, and only once in the file
=======
the lines that replace them
>>>>>>> NEW

One FILE can have several edits. For a new file, leave the part under OLD empty. Only .blood files in ${folder}/ can change. Test new behavior with a new test in a file that ends in _tests.blood. Change a test that is there only if the owner asked for something else than it expects. No comments in the code. If the wish can't be done in this app, answer with the sentence alone and say why.`,
    `# How apps are written\n\n${lessons(project)}`,
    `# What the library has\n\nThese are its public names. An app writes them with \`native.\` in front, and calls the methods of View as \`v.name(..)\`.\n\n${library()}`,
    `# The app\n\n${Object.entries(files).map(([name, text]) => `FILE ${name}\n${plain(text)}`).join('\n\n')}`,
  ]
  if (log.length) parts.push(`# Changed before, newest last\n\n${log.slice(-5).map((entry) => `"${entry.words}": ${entry.said}`).join('\n')}`)
  parts.push(`# The wish\n\n${words}`)
  if (problem) parts.push(`# Your last answer\n\n${answer}\n\nIt was not used:\n\n${problem}\n\nAnswer again in the same form, with all edits. They start from the app above, not from your last answer.`)
  return parts.join('\n\n')
}

export function readAnswer(text) {
  const [said, ...parts] = plain(text).split(/^FILE +/m)
  const edits = []
  for (const part of parts) {
    const end = part.indexOf('\n')
    const name = part.slice(0, end).trim()
    for (const [, before, after] of part.slice(end + 1).matchAll(EDIT)) edits.push({ name, before, after })
  }
  return { said: said.replace(/```\w*/g, '').replace(/\s+/g, ' ').trim(), edits, broken: edits.length === 0 && (parts.length > 0 || said.includes('<<<<<<<')) }
}

export function applyEdits(files, edits, folder) {
  const next = { ...files }
  const allowed = new RegExp(`^${folder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/([\\w-]+/)*[\\w-]+\\.blood$`)
  for (const { name, before, after } of edits) {
    if (!allowed.test(name) || name === `${folder}/package.blood`) throw new Error(`${name} can't be changed.`)
    const text = plain(next[name] ?? '')
    if (!before.trim()) {
      if (text) throw new Error(`${name} is there already, so the part under OLD can't be empty.`)
      next[name] = after
      continue
    }
    const at = text.indexOf(before)
    if (at < 0) throw new Error(`These lines are not in ${name}:\n${before}`)
    if (text.indexOf(before, at + 1) >= 0) throw new Error(`These lines are more than once in ${name}:\n${before}`)
    const changed = text.slice(0, at) + after + text.slice(at + before.length)
    next[name] = (next[name] ?? '').includes('\r\n') ? changed.replace(/\n/g, '\r\n') : changed
  }
  return next
}

const same = (one, other) => {
  const names = Object.keys(one)
  return names.length === Object.keys(other).length && names.every((name) => one[name] === other[name])
}

export async function tryOut(project, files) {
  const root = join(project.work, 'change')
  rmSync(join(root, project.options.app), { recursive: true, force: true })
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), text)
  }
  cpSync(join(project.root, 'package.json'), join(root, 'package.json'))
  const bench = openProject(root)
  syncProject(bench)
  const problemOf = (error) => {
    if (error instanceof BloodError) return error.message
    throw error
  }
  const [trouble, output] = await Promise.all([
    buildWasm(bench).then(() => '', problemOf),
    blood(bench, ['test', '--json']).catch(problemOf),
  ])
  if (trouble) return { builds: false, failing: [], problem: trouble }
  const line = output.split('\n').findLast((text) => text.startsWith('{"'))
  if (!line) return { builds: true, failing: [], problem: '' }
  const report = JSON.parse(line)
  const failing = report.choices
    .filter(({ refusal, observation }) => refusal || observation?.stop !== 'Complete')
    .map(({ name }) => name.slice(name.indexOf('.') + 1))
  return { builds: true, failing, problem: failing.length ? describeTests(report) : '' }
}

export function openChanges(project, ask, tell = (view) => {}) {
  const memory = join(project.work, 'changes.json')
  const log = existsSync(memory) ? JSON.parse(readFileSync(memory, 'utf8')) : []
  let state = { phase: 'ready', words: '', said: '', problem: '', detail: '', round: 1, tests: [] }
  let running = null
  let waiting = null
  let checked = null

  const set = (change) => {
    state = { ...state, ...change }
    tell(view())
  }
  const view = () => ({ ...state, log: log.map(({ words, said, edits }) => ({ words, said, edits })) })
  const remember = () => {
    mkdirSync(project.work, { recursive: true })
    replaceFile(memory, JSON.stringify(log))
  }

  function write(from, to) {
    if (!same(readApp(project), from)) return false
    const names = new Set([...Object.keys(from), ...Object.keys(to)])
    for (const name of names) {
      const path = join(project.root, name)
      if (from[name] === to[name]) continue
      if (to[name] === undefined) {
        rmSync(path)
        continue
      }
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, to[name])
    }
    return true
  }

  function keep({ files, next, words, said, edits }) {
    if (!write(files, next)) return set({ phase: 'ready', said: '', problem: 'The app was changed somewhere else in the meantime. Say it again.' })
    const before = {}
    const after = {}
    for (const name of Object.keys(next)) {
      if (files[name] === next[name]) continue
      before[name] = files[name] ?? null
      after[name] = next[name]
    }
    log.push({ words, said, edits, before, after })
    remember()
    set({ phase: 'ready', said, problem: '' })
  }

  async function failingNow(files) {
    if (!checked || !same(checked.files, files)) checked = { files, failing: (await tryOut(project, files)).failing }
    return checked.failing
  }

  async function change(words, signal) {
    const files = readApp(project)
    const before = failingNow(files)
    before.catch(() => {})
    let known = []
    const fine = ({ builds, failing }) => builds && failing.every((name) => known.includes(name))
    let answer = ''
    let problem = ''
    for (let round = 1; round <= ROUNDS; round++) {
      set({ phase: 'writing', round })
      answer = await ask(writePrompt(project, files, words, { log, answer, problem }), signal)
      known = await before
      signal.throwIfAborted()
      const { said, edits, broken } = readAnswer(answer)
      if (!edits.length && !broken) return set({ phase: 'ready', said, problem: said ? '' : 'The answer was empty. Say it again.' })
      let next
      try {
        if (broken) throw new Error('The edits are not in the form above.')
        next = applyEdits(files, edits, project.options.app)
      } catch (error) {
        problem = error.message
        continue
      }
      set({ phase: 'testing', round })
      const kept = { ...next }
      for (const name of Object.keys(files)) if (TESTS.test(name)) kept[name] = files[name]
      const old = await tryOut(project, kept)
      signal.throwIfAborted()
      const all = same(kept, next) ? old : await tryOut(project, next)
      signal.throwIfAborted()
      if (fine(all)) {
        checked = { files: next, failing: all.failing }
        const wish = { files, next, words, said, edits }
        if (fine(old)) return keep(wish)
        waiting = wish
        return set({ phase: 'asking', said, tests: old.failing.filter((name) => !known.includes(name)) })
      }
      problem = all.problem
    }
    set({ phase: 'ready', said: '', problem: `That didn't work after ${ROUNDS} tries, so your app is as it was.`, detail: problem })
  }

  return {
    view,
    async say(words) {
      if (running || waiting) return false
      running = new AbortController()
      set({ words, said: '', problem: '', detail: '', tests: [], phase: 'writing', round: 1 })
      try {
        await change(words, running.signal)
      } catch (error) {
        const stopped = running.signal.aborted
        set({ phase: 'ready', said: stopped ? 'Stopped. Your app is as it was.' : '', problem: stopped ? '' : error.message })
      } finally {
        running = null
      }
      return true
    },
    stop() {
      running?.abort()
    },
    decide(yes) {
      if (!waiting) return false
      const wish = waiting
      waiting = null
      if (yes) keep(wish)
      else set({ phase: 'ready', said: 'Your app is as it was.', problem: '' })
      return true
    },
    undo() {
      const last = log.at(-1)
      if (running || waiting || !last) return false
      const now = readApp(project)
      if (Object.entries(last.after).some(([name, text]) => now[name] !== text)) {
        set({ said: '', problem: 'The app was changed somewhere else after this, so it can only be undone in your editor.' })
        return false
      }
      const next = { ...now }
      for (const [name, text] of Object.entries(last.before)) {
        if (text === null) delete next[name]
        else next[name] = text
      }
      write(now, next)
      log.pop()
      remember()
      set({ words: '', said: `Undone: ${last.words}`, problem: '' })
      return true
    },
  }
}
