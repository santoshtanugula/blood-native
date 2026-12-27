import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { repository } from '../tools/project.mjs'

const require = createRequire(import.meta.url)
const plugin = require('../app.plugin.js')
const { compileModsAsync, withPlugins } = require('expo/config-plugins')

const ALL = 'armeabi-v7a,arm64-v8a,x86,x86_64'

async function gradle(options: object, processors: string) {
  const root = mkdtempSync(join(tmpdir(), 'blood-native-'))
  mkdirSync(join(root, 'src'))
  mkdirSync(join(root, 'android'))
  writeFileSync(join(root, 'src/package.blood'), 'Package { name: "app" }\n')
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', 'blood-native': options }))
  writeFileSync(join(root, 'android/gradle.properties'), `android.minSdkVersion=24\nreactNativeArchitectures=${processors}\n`)
  const config = plugin({ name: 'app', slug: 'app', android: { package: 'app.test' }, ios: { bundleIdentifier: 'app.test' } })
  const { _internal } = await compileModsAsync(config, { projectRoot: root, platforms: ['android'], introspect: true })
  const properties: { type: string; key: string; value: string }[] = _internal.modResults.android.gradleProperties
  return Object.fromEntries(properties.filter(({ type }) => type === 'property').map(({ key, value }) => [key, value]))
}

test('an app that only runs its native library is built for 64-bit ARM alone', async () => {
  assert.deepEqual(await gradle({ engine: 'native' }, ALL), { 'android.minSdkVersion': '28', reactNativeArchitectures: 'arm64-v8a' })
})

test('an app with a JavaScript copy is built for every processor', async () => {
  for (const options of [{}, { engine: 'auto' }, { engine: 'javascript' }]) {
    assert.equal((await gradle(options, ALL)).reactNativeArchitectures, ALL)
  }
})

test('only an app that adds the calendar asks for it', async () => {
  const asks = async (folder: string) => {
    const root = join(repository, folder)
    const { expo } = JSON.parse(readFileSync(join(root, 'app.json'), 'utf8'))
    const plugins = expo.plugins.filter((entry: unknown) => entry !== 'blood-native')
    const config = withPlugins({ ...expo, _internal: { projectRoot: root }, ios: { bundleIdentifier: 'app.test' }, android: { package: 'app.test' } }, plugins)
    const { ios, android } = await compileModsAsync(config, { projectRoot: root, platforms: ['ios', 'android'], introspect: true })
    return [Object.keys(ios.infoPlist), android.permissions ?? []].flat().filter((name: string) => /calendar|reminder/i.test(name)).sort()
  }
  assert.doesNotMatch(readFileSync(join(repository, 'template/package.json'), 'utf8'), /calendar/)
  assert.deepEqual(await asks('examples/power'), [])
  assert.deepEqual(await asks('examples/day'), [
    'NSCalendarsFullAccessUsageDescription',
    'NSCalendarsUsageDescription',
    'android.permission.READ_CALENDAR',
    'android.permission.WRITE_CALENDAR',
  ])
})

test('the processors an app chose itself are kept', async () => {
  assert.equal((await gradle({}, 'arm64-v8a,x86_64')).reactNativeArchitectures, 'arm64-v8a,x86_64')
})
