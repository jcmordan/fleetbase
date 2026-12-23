// Static checks of the config bundle image (contract F): a scratch image that carries the units, the env
// templates and the MySQL init scripts of one commit. Built-ins only.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEPLOY = join(HERE, '..')
const dockerfile = () => {
  assert.ok(existsSync(join(HERE, 'Dockerfile')), 'deploy/bundle/Dockerfile is missing')
  return readFileSync(join(HERE, 'Dockerfile'), 'utf8')
}
// Instructions with comments and blank lines dropped, line continuations joined.
const instructions = () =>
  dockerfile()
    .replace(/\\\r?\n/g, ' ')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))

describe('the bundle Dockerfile', () => {
  test('is exactly the six instructions of the contract, in order', () => {
    assert.deepEqual(instructions(), [
      'FROM scratch',
      'ARG REVISION',
      'LABEL org.opencontainers.image.revision=$REVISION',
      'COPY quadlet/ deploy/quadlet/',
      'COPY env/ deploy/env/',
      'COPY mysql/initdb.d/ docker-entrypoint-initdb.d/',
    ])
  })

  test('starts from scratch, so the bundle holds files only and no shell or tools', () => {
    assert.equal(instructions()[0], 'FROM scratch')
    assert.ok(!instructions().some(line => /^(RUN|CMD|ENTRYPOINT|ADD|USER|ENV)\b/.test(line)))
  })

  test('has no default for the revision: a build without --build-arg is visible, not silently labelled', () => {
    assert.ok(!instructions().some(line => /^ARG\s+REVISION\s*=/.test(line)))
  })
})

describe('the bundle build context (deploy/)', () => {
  for (const source of ['quadlet', 'env', 'mysql/initdb.d']) {
    test(`${source} exists and is not empty`, () => {
      const dir = join(DEPLOY, source)
      assert.ok(existsSync(dir) && statSync(dir).isDirectory(), `deploy/${source} is missing`)
      assert.ok(readdirSync(dir).length > 0, `deploy/${source} is empty`)
    })
  }

  test('the env directory holds the shared API constants the deploy compares against', () => {
    assert.ok(existsSync(join(DEPLOY, 'env', 'api-common.env')), 'deploy/env/api-common.env is missing')
  })

  test('the MySQL init directory holds at least one .sql script', () => {
    const dir = join(DEPLOY, 'mysql', 'initdb.d')
    assert.ok(existsSync(dir) && readdirSync(dir).some(name => name.endsWith('.sql')))
  })

  test('every MySQL init file is a numbered .sql script, so the entrypoint runs each one in a known order', () => {
    for (const name of readdirSync(join(DEPLOY, 'mysql', 'initdb.d'))) assert.match(name, /^\d{2}-[a-z0-9-]+\.sql$/)
  })

  test('the quadlet directory of the context is the one bootstrap installs from', () => {
    const quadlet = join(DEPLOY, 'quadlet')
    assert.ok(existsSync(quadlet) && readdirSync(quadlet).some(name => name.endsWith('.container')))
  })
})
