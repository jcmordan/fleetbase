// The forced command: the status and health verbs. Harness: deploy-harness.mjs.
import assert from 'node:assert/strict'
import { readFileSync, rmSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { PINNED, PREFIX, createHarness, ref, release, targetLines, withoutPin } from './deploy-harness.mjs'
import { installStub } from './test-helpers.mjs'

let h
beforeEach(() => {
  h = createHarness()
})
afterEach(() => h.cleanup())

const A = release(1)
const OTHER = release(9)
const TOOLS = /^(flock|systemctl|curl) /
const NOT_RUNNING = 'api not-running\nconsole not-running\nsocket not-running\nbundle not-running\n'
const containerFile = unit => `container-${unit}`

describe('status', () => {
  test('prints the digests of the running containers and the bundle, in the order api, console, socket, bundle', () => {
    h.deployOk(A)
    const result = h.run('status')
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, targetLines(A))
    assert.equal(result.stderr, '')
  })

  test('asks podman about the five pinned containers and takes neither the lock nor systemctl nor curl', () => {
    h.deployOk(A)
    const mark = h.calls().length
    h.run('status')
    const made = h.since(mark).map(withoutPin)
    for (const unit of PINNED) {
      assert.ok(made.includes(`podman container inspect --format {{.State.Running}} {{.ImageName}} ${unit}`), unit)
    }
    assert.deepEqual(made.filter(line => TOOLS.test(line)), [])
  })

  test('says not-running for everything and exits 1 before any deploy', () => {
    const result = h.run('status')
    assert.equal(result.status, 1)
    assert.equal(result.stdout, NOT_RUNNING)
  })

  for (const unit of ['application', 'queue', 'scheduler']) {
    test(`reports the api as not-running when ${unit} is stopped, whatever the others do`, () => {
      h.deployOk(A)
      h.control(containerFile(unit), `false ${ref('api', A.api)}\n`)
      const result = h.run('status')
      assert.equal(result.status, 1)
      assert.equal(result.stdout, `api not-running\nconsole ${A.console}\nsocket ${A.socket}\nbundle ${A.bundle}\n`)
    })

    test(`reports the api as not-running when ${unit} is missing`, () => {
      h.deployOk(A)
      rmSync(join(h.dir.stub, containerFile(unit)))
      const result = h.run('status')
      assert.equal(result.status, 1)
      assert.match(result.stdout, /^api not-running\n/)
    })

    test(`reports the api as not-running when ${unit} runs another digest than the other two`, () => {
      h.deployOk(A)
      h.control(containerFile(unit), `true ${ref('api', OTHER.api)}\n`)
      const result = h.run('status')
      assert.equal(result.status, 1)
      assert.match(result.stdout, /^api not-running\n/)
    })
  }

  test('prints the api digest when the three api containers share it', () => {
    h.deployOk(A)
    assert.match(h.run('status').stdout, new RegExp(`^api ${A.api}\\n`))
  })

  for (const unit of ['console', 'socket']) {
    test(`reports ${unit} as not-running when it is missing, and the rest as they are`, () => {
      h.deployOk(A)
      rmSync(join(h.dir.stub, containerFile(unit)))
      const result = h.run('status')
      assert.equal(result.status, 1)
      const expected = { api: A.api, console: A.console, socket: A.socket, bundle: A.bundle }
      const lines = Object.entries(expected).map(([name, value]) => (name === unit ? `${name} not-running` : `${name} ${value}`))
      assert.equal(result.stdout, `${lines.join('\n')}\n`)
    })
  }

  test('reports an image without a digest as not-running', () => {
    h.deployOk(A)
    h.control(containerFile('console'), 'true localhost/console:latest\n')
    assert.match(h.run('status').stdout, /\nconsole not-running\n/)
  })

  test('reports a missing current link as a bundle that is not running', () => {
    h.deployOk(A)
    unlinkSync(join(h.dir.state, 'current'))
    const result = h.run('status')
    assert.equal(result.status, 1)
    assert.equal(result.stdout, `api ${A.api}\nconsole ${A.console}\nsocket ${A.socket}\nbundle not-running\n`)
  })

  test('writes one journal line, ok or failed', () => {
    h.deployOk(A)
    h.run('status')
    rmSync(join(h.dir.stub, containerFile('console')))
    h.run('status')
    assert.deepEqual(h.logged().filter(line => /^status /.test(line)), ['status ok', 'status failed (exit 1)'])
  })

  test('sends the errors of podman to the journal, never to the client', () => {
    installStub(h.dir.bin, 'podman', `#!/bin/bash\necho "podman $*" >> "$STUB_LOG"\necho 'Error: no such container: boom-4411' >&2\nexit 125\n`)
    const result = h.run('status')
    assert.equal(result.status, 1)
    assert.equal(result.stdout, NOT_RUNNING)
    assert.equal(result.stderr, '')
    assert.ok(h.logged().some(line => line.includes('Error: no such container: boom-4411')), h.logged().join('\n'))
  })
})

describe('health', () => {
  const unhealthy = (name, why, setup) => {
    test(`says unhealthy and names ${name} when ${why}`, () => {
      h.deployOk(A)
      setup()
      const result = h.run('health')
      assert.equal(result.status, 1, result.stderr)
      assert.equal(result.stdout, 'unhealthy\n')
      assert.equal(result.stderr, `${PREFIX}unhealthy: ${name}\n`)
    })
  }

  test('says healthy and exits 0 when every probe passes', () => {
    h.deployOk(A)
    const result = h.run('health')
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, 'healthy\n')
    assert.equal(result.stderr, '')
  })

  test('probes once, with no lock and no systemctl, the way a deploy probes', () => {
    h.deployOk(A)
    const mark = h.calls().length
    h.run('health')
    const made = h.since(mark).map(withoutPin)
    assert.deepEqual(made.filter(line => TOOLS.test(line) && !line.startsWith('curl ')), [])
    assert.deepEqual(made.filter(line => line.startsWith('curl ')), [
      'curl -fsS --max-time 10 http://127.0.0.1:18000/health',
      'curl -fsS --max-time 10 -o /dev/null http://127.0.0.1:18001/',
      'curl -fsS --max-time 10 -o /dev/null http://127.0.0.1:18002/health-check',
    ])
    assert.ok(made.includes('podman exec mysql mysqladmin ping -h 127.0.0.1 --silent'))
    assert.ok(made.includes('podman exec redis redis-cli ping'))
  })

  test('does not depend on the tunnel: nothing in a health run names cloudflared', () => {
    h.deployOk(A)
    const mark = h.calls().length
    assert.equal(h.run('health').status, 0)
    assert.deepEqual(h.since(mark).filter(line => /cloudflared/.test(line)), [])
  })

  unhealthy('pins', 'the queue runs another digest', () => h.control(containerFile('queue'), `true ${ref('api', OTHER.api)}\n`))
  unhealthy('pins', 'the socket container is missing', () => rmSync(join(h.dir.stub, containerFile('socket'))))
  unhealthy('pins', 'the console container is stopped', () => h.control(containerFile('console'), `false ${ref('console', A.console)}\n`))
  unhealthy('api', 'its endpoint fails', () => h.control('fail-18000', '1000'))
  unhealthy('api', 'its body does not say ok', () => h.control('api-body', '{"status":"down"}\n'))
  unhealthy('console', 'its endpoint fails', () => h.control('fail-18001', '1000'))
  unhealthy('socket', 'its endpoint fails', () => h.control('fail-18002', '1000'))
  unhealthy('mysql', 'the ping fails', () => h.control('fail-mysql'))
  unhealthy('redis', 'the ping fails', () => h.control('fail-redis'))
  unhealthy('redis', 'the ping prints no PONG', () => h.control('redis-silent'))

  test('names every failed probe, comma separated, in probe order', () => {
    h.deployOk(A)
    h.control('fail-18001', '1000')
    h.control('fail-redis')
    const result = h.run('health')
    assert.equal(result.status, 1)
    assert.equal(result.stdout, 'unhealthy\n')
    assert.match(result.stderr, new RegExp(`^${PREFIX}unhealthy: console, ?redis\\n$`))
  })

  test('exits 1 and names the pins when nothing was ever deployed', () => {
    const result = h.run('health')
    assert.equal(result.status, 1)
    assert.equal(result.stdout, 'unhealthy\n')
    assert.match(result.stderr, /^fleetbase-deploy: unhealthy: .*pins/)
  })

  test('reads the pinned digest from the drop-in: a container running an image the drop-in does not pin is unhealthy', () => {
    h.deployOk(A)
    const dropin = h.dropinPath('console')
    assert.equal(readFileSync(dropin, 'utf8'), h.expectedDropin('console', A.console))
    h.control(containerFile('console'), `true ${ref('console', OTHER.console)}\n`)
    assert.equal(h.run('health').status, 1)
  })

  test('writes one journal line, ok or failed', () => {
    h.deployOk(A)
    h.run('health')
    h.control('fail-mysql')
    h.run('health')
    assert.deepEqual(h.logged().filter(line => /^health /.test(line)), ['health ok', 'health failed (exit 1)'])
  })
})
