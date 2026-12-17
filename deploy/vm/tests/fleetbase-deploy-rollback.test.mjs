// The forced command: rollback, and what a healthy deploy prunes. Harness: deploy-harness.mjs.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { PINNED, PREFIX, RESTART_LINE, absent, createHarness, hexOf, ref, release, targetLines, withoutPin } from './deploy-harness.mjs'
import { put } from './test-helpers.mjs'

let h
beforeEach(() => {
  h = createHarness()
})
afterEach(() => h.cleanup())

const A = release(1)
const B = release(2)
const C = release(3)
const TOOLS = /^(podman|systemctl|curl|timeout) /

describe('rollback', () => {
  test('restores the four previous digests, drops the previous files and refuses a second rollback', () => {
    h.deployOk(A)
    h.deployOk(B)
    const mark = h.calls().length
    const result = h.run('rollback')
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, targetLines(A))
    assert.equal(result.stderr, '')
    for (const unit of PINNED) {
      const kind = ['application', 'queue', 'scheduler'].includes(unit) ? 'api' : unit
      assert.equal(h.dropinText(unit), h.expectedDropin(kind, A[kind]), unit)
      assert.ok(absent(h.dropinPath(unit, '10-image.conf.prev')), unit)
    }
    assert.equal(h.linkTarget('current'), h.bundleDir(A.bundle))
    assert.ok(absent(join(h.dir.state, 'previous')))
    assert.deepEqual(
      h.since(mark).filter(line => line.startsWith('systemctl ')),
      ['systemctl --user daemon-reload', RESTART_LINE],
    )

    assert.equal(h.run('status').stdout, targetLines(A))
    const after = h.calls().length
    const second = h.run('rollback')
    assert.equal(second.status, 7)
    assert.equal(second.stderr, `${PREFIX}refused: no previous version\n`)
    assert.deepEqual(h.since(after).filter(line => TOOLS.test(line)), [])
  })

  test('never runs a migration, pulls nothing while the previous images are on the VM, and starts nothing', () => {
    h.deployOk(A)
    h.deployOk(B)
    const mark = h.calls().length
    assert.equal(h.run('rollback').status, 0)
    const made = h.since(mark).map(withoutPin)
    assert.deepEqual(made.filter(line => /^(timeout|podman run|podman pull)/.test(line)), [])
    assert.deepEqual(made.filter(line => line.startsWith('systemctl --user start ')), [])
    assert.deepEqual(made.filter(line => /cloudflared/.test(line)), [])
  })

  test('checks each distinct previous image once', () => {
    h.deployOk(A)
    h.deployOk(B)
    const mark = h.calls().length
    h.run('rollback')
    const made = h.since(mark).map(withoutPin)
    const checks = made.filter(line => line.startsWith('podman image exists '))
    assert.deepEqual(checks.sort(), [ref('api', A.api), ref('console', A.console), ref('socket', A.socket)].map(r => `podman image exists ${r}`).sort())
  })

  test('exits 7 and touches nothing when nothing was ever deployed', () => {
    const result = h.run('rollback')
    assert.equal(result.status, 7)
    assert.equal(result.stderr, `${PREFIX}refused: no previous version\n`)
    assert.equal(result.stdout, '')
    assert.deepEqual(h.guardedCalls(), [])
  })

  test('exits 7 after a first deploy, which has no previous version', () => {
    h.deployOk(A)
    assert.equal(h.run('rollback').status, 7)
  })

  test('exits 7 when the previous file of one of the five units is missing', () => {
    h.deployOk(A)
    h.deployOk(B)
    rmSync(h.dropinPath('scheduler', '10-image.conf.prev'))
    const before = h.snapshot()
    const result = h.run('rollback')
    assert.equal(result.status, 7)
    assert.deepEqual(h.snapshot(), before)
  })

  test('exits 7 and touches nothing when the previous link is missing though the previous files are all there', () => {
    h.deployOk(A)
    h.deployOk(B)
    unlinkSync(join(h.dir.state, 'previous'))
    const before = h.snapshot()
    const mark = h.calls().length
    const result = h.run('rollback')
    assert.equal(result.status, 7)
    assert.equal(result.stderr, `${PREFIX}refused: no previous version\n`)
    assert.deepEqual(h.snapshot(), before)
    assert.deepEqual(h.since(mark).filter(line => TOOLS.test(line)), [])
  })

  test('exits 1 when the restored version is unhealthy', () => {
    h.deployOk(A)
    h.deployOk(B)
    h.control('fail-18000', '1000')
    const result = h.run('rollback')
    assert.equal(result.status, 1)
    assert.equal(result.stderr, `${PREFIX}health check failed after the rollback\n`)
    assert.ok(h.logged().some(line => /^rollback failed \(exit 1\)$/.test(line)), h.logged().join('\n'))
  })

  test('logs the verb and the outcome', () => {
    h.deployOk(A)
    h.deployOk(B)
    h.run('rollback')
    assert.equal(h.logged().at(-1), 'rollback ok')
  })

  test('refuses while the user has Quadlet files that would override the units, restoring nothing', () => {
    h.deployOk(A)
    h.deployOk(B)
    put(join(h.dir.root, 'home', '.config', 'containers', 'systemd', 'queue.container'), 'x\n')
    const before = h.snapshot()
    const mark = h.calls().length
    const result = h.run('rollback')
    assert.equal(result.status, 4)
    assert.match(result.stderr, /would override the installed units/)
    assert.deepEqual(h.snapshot(), before)
    assert.deepEqual(h.since(mark).filter(line => TOOLS.test(line)), [])
  })
})

describe('rollback to an image that is no longer on the VM', () => {
  const dropImages = predicate => h.control('images', `${h.images().filter(line => !predicate(line)).join('\n')}\n`)

  test('pulls the missing previous images, each distinct one once, and then restores them', () => {
    h.deployOk(A)
    h.deployOk(B)
    dropImages(line => line.includes(hexOf(A.api)) || line.includes(hexOf(A.console)))
    const mark = h.calls().length
    const result = h.run('rollback')
    assert.equal(result.status, 0, result.stderr)
    const auth = join(h.dir.config, 'registry', 'auth.json')
    const pulls = h.since(mark).map(withoutPin).filter(line => line.startsWith('podman pull '))
    assert.deepEqual(pulls.sort(), [ref('api', A.api), ref('console', A.console)].map(r => `podman pull --quiet --authfile ${auth} ${r}`).sort())
    assert.equal(h.run('status').stdout, targetLines(A))
  })

  test('exits 4 naming the image when it is gone from the VM and the registry, before any file changes', () => {
    h.deployOk(A)
    h.deployOk(B)
    dropImages(line => line.includes(hexOf(A.socket)))
    h.control('pull-fail', hexOf(A.socket))
    const before = h.snapshot()
    const mark = h.calls().length
    const result = h.run('rollback')
    assert.equal(result.status, 4, result.stderr)
    assert.equal(result.stderr, `${PREFIX}previous image ${ref('socket', A.socket)} is gone from the VM and the registry\n`)
    assert.equal(result.stdout, '')
    assert.deepEqual(h.snapshot(), before)
    assert.deepEqual(h.since(mark).filter(line => /^systemctl --user (restart|start) |^timeout /.test(line)), [])
    assert.equal(h.dropinText('application'), h.expectedDropin('api', B.api))
  })
})

describe('what a healthy deploy prunes', () => {
  const THIRD_PARTY = `docker.io/library/mysql@sha256:${'d'.repeat(64)}`
  const MICRO_ERP = `registry.example.internal:5000/micro-erp-api@sha256:${'e'.repeat(64)}`
  const LOOKALIKE = `registry.example.internal:5000/fleetbase-apix@sha256:${'f'.repeat(64)}`
  const keptElsewhere = [THIRD_PARTY, MICRO_ERP, LOOKALIKE]
  const fleetbaseImages = rel => ['api', 'console', 'socket', 'bundle'].map(kind => ref(kind, rel[kind]))
  const rmiCalls = () => h.calls().map(withoutPin).filter(line => line.startsWith('podman rmi '))

  test('keeps the current and previous images and bundles, and removes every older Fleetbase one', () => {
    const X = release(0)
    h.control('images', `${[...fleetbaseImages(X), ...keptElsewhere].join('\n')}\n`)
    mkdirSync(join(h.dir.state, 'bundles', hexOf(X.bundle)), { recursive: true })
    h.deployOk(A)
    h.deployOk(B)
    assert.deepEqual(h.images().sort(), [...keptElsewhere, ...fleetbaseImages(A), ...fleetbaseImages(B)].sort())
    assert.deepEqual(h.bundles(), [hexOf(A.bundle), hexOf(B.bundle)].sort())

    h.deployOk(C)
    assert.deepEqual(h.images().sort(), [...keptElsewhere, ...fleetbaseImages(B), ...fleetbaseImages(C)].sort())
    assert.deepEqual(h.bundles(), [hexOf(B.bundle), hexOf(C.bundle)].sort())
  })

  test('removes images one by one with podman rmi, never with image prune, and only the older Fleetbase ones', () => {
    h.deployOk(A)
    h.deployOk(B)
    h.deployOk(C)
    assert.deepEqual(
      rmiCalls().sort(),
      fleetbaseImages(A).map(r => `podman rmi ${r}`).sort(),
    )
    assert.deepEqual(h.calls().filter(line => /image prune|system prune/.test(line)), [])
  })

  test('removes nothing the five pins or their previous files still name', () => {
    h.deployOk(A)
    h.deployOk(B)
    assert.deepEqual(rmiCalls(), [])
    for (const unit of PINNED) assert.ok(existsSync(h.dropinPath(unit, '10-image.conf.prev')), unit)
  })

  test('prunes after the deploy is healthy, not before', () => {
    h.deployOk(A)
    const calls = h.calls()
    const lastProbe = calls.map(line => line.startsWith('curl ')).lastIndexOf(true)
    const listing = calls.findIndex(line => line.startsWith('podman images '))
    assert.ok(listing > lastProbe, 'the image listing comes after the last probe')
  })

  test('redeploying the current release removes nothing', () => {
    h.deployOk(A)
    h.deployOk(A)
    assert.deepEqual(rmiCalls(), [])
    assert.deepEqual(h.bundles(), [hexOf(A.bundle)])
  })

  test('the files of the bundle directories that stay are kept, the others are deleted whole', () => {
    h.deployOk(A)
    h.deployOk(B)
    h.deployOk(C)
    assert.ok(existsSync(join(h.bundleDir(C.bundle), 'deploy', 'quadlet', 'queue.container')))
    assert.ok(existsSync(join(h.bundleDir(B.bundle), 'deploy', 'quadlet', 'queue.container')))
    assert.ok(absent(h.bundleDir(A.bundle)))
  })

  test('only the four Fleetbase repositories are touched in the registry namespace of the images', () => {
    h.deployOk(A)
    h.deployOk(B)
    h.deployOk(C)
    for (const line of rmiCalls()) assert.match(line, /^podman rmi registry\.example\.internal:5000\/fleetbase-(api|console|socket|deploy-bundle)@sha256:[0-9a-f]{64}$/)
  })
})
