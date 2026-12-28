// The console image and the runtime config the VM mounts over it (/etc/fleetbase/console/fleetbase.config.json).
// A production build ignores that file unless it is built with DISABLE_RUNTIME_CONFIG=false, so the image must
// take that build argument and, without it, build as before. Built-ins only: nothing here builds the console.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { REPO_ROOT, RUN_TIMEOUT_MS, code } from './test-helpers.mjs'

const read = (...path) => readFileSync(join(REPO_ROOT, ...path), 'utf8')

// The instructions of the build stage: everything before the second FROM.
const buildStage = () => {
  const instructions = code(read('console', 'Dockerfile'))
    .replace(/\\\r?\n/g, ' ')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
  const serve = instructions.findIndex((line, i) => i > 0 && /^FROM\b/.test(line))
  assert.ok(serve > 0, 'console/Dockerfile has a build stage and a serve stage')
  return instructions.slice(0, serve)
}

// APP.disableRuntimeConfig as console/config/environment.js compiles it into a build, in a process of its own.
const disableRuntimeConfig = (environment, setting = {}) => {
  const script = `process.stdout.write(JSON.stringify(require('./config/environment.js')(${JSON.stringify(environment)}).APP.disableRuntimeConfig))`
  const run = spawnSync(process.execPath, ['-e', script], {
    cwd: join(REPO_ROOT, 'console'),
    env: { PATH: process.env.PATH, ...setting },
    encoding: 'utf8',
    timeout: RUN_TIMEOUT_MS,
  })
  assert.equal(run.status, 0, run.stderr)
  return JSON.parse(run.stdout)
}

describe('the console image takes DISABLE_RUNTIME_CONFIG as a build argument', () => {
  test('it is declared in the build stage, before the build that reads it', () => {
    const stage = buildStage()
    const arg = stage.findIndex(line => /^ARG\s+DISABLE_RUNTIME_CONFIG\b/.test(line))
    const build = stage.findIndex(line => /^RUN\s+pnpm build\b/.test(line))
    assert.ok(arg >= 0, 'ARG DISABLE_RUNTIME_CONFIG is missing: docker build ignores the argument')
    assert.ok(build > arg, 'the build runs before the argument is declared')
  })

  test('it has no default and no ENV: a build without it, and an image built from this stage, are unchanged', () => {
    const stage = buildStage()
    assert.ok(stage.includes('ARG DISABLE_RUNTIME_CONFIG'))
    assert.deepEqual(stage.filter(line => /^ENV\b.*DISABLE_RUNTIME_CONFIG/.test(line)), [])
  })
})

describe('what the argument does to a production build', () => {
  test('without it the mounted runtime config is ignored, as upstream', () => {
    assert.equal(disableRuntimeConfig('production'), true)
  })

  test('false makes the console read the mounted runtime config', () => {
    assert.equal(disableRuntimeConfig('production', { DISABLE_RUNTIME_CONFIG: 'false' }), false)
  })
})

describe('the mounted runtime config', () => {
  test('holds only keys the console accepts at run time', () => {
    const writer = /\nconsole_config\(\) \{\n([\s\S]*?)\n\}/.exec(read('deploy', 'vm', 'bootstrap.sh'))
    assert.ok(writer, 'bootstrap.sh defines console_config')
    const written = [...writer[1].matchAll(/"([A-Z_]+)": /g)].map(match => match[1])
    const map = /const RUNTIME_CONFIG_MAP = \{\n([\s\S]*?)\n\};/.exec(read('console', 'app', 'utils', 'runtime-config.js'))
    assert.ok(map, 'runtime-config.js defines RUNTIME_CONFIG_MAP')
    const accepted = [...map[1].matchAll(/^\s*([A-Z_]+):/gm)].map(match => match[1])
    assert.ok(written.includes('API_HOST') && written.includes('SOCKETCLUSTER_HOST'))
    assert.deepEqual(written.filter(key => !accepted.includes(key)), [])
  })
})
