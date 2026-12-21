// The forced command when the world interrupts it: a migration that has to be killed, and a deploy that
// is signalled or runs out of disk while the pins switch. Harness: deploy-harness.mjs. The fakes that only
// these tests need are written into the harness's bin directory, which comes first on PATH.
import assert from 'node:assert/strict'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { PINNED, PREFIX, absent, createHarness, release, targetLines } from './deploy-harness.mjs'
import { FAKES, installStub } from './test-helpers.mjs'

let h
beforeEach(() => {
  h = createHarness()
})
afterEach(() => h.cleanup())

const A = release(1)
const B = release(2)
const MIGRATE_RM = 'podman rm -f fleetbase-migrate'
const afterMigration = calls => calls.slice(calls.findIndex(line => line.startsWith('timeout ')) + 1)

// A mv that signals the script, its parent, as it moves the third drop-in file whose source ends in
// `10-image.conf.<suffix>`: `new` while the pins switch, `prev` while a rollback restores them.
const signalOnThirdMove = (signal, suffix) => {
  installStub(
    h.dir.bin,
    'mv',
    `#!/bin/bash
case "\${*: -2:1}" in
  *10-image.conf.${suffix})
    n=$(( $(cat "$STUB_DIR/mv-count" 2>/dev/null || echo 0) + 1 ))
    echo "$n" > "$STUB_DIR/mv-count"
    [ "$n" -ne 3 ] || kill -${signal} "$PPID"
    ;;
esac
exec /bin/mv "$@"
`,
  )
}

describe('a migration that does not finish', () => {
  // With a limit of 0 s every elapsed time is past the limit, and with 1000 s none is: no waiting.
  test('after the time limit is reported as the timeout, and the migration container is removed first', () => {
    h.control('run-rc', '137')
    const result = h.deploy(A, { FLEETBASE_MIGRATE_TIMEOUT: '0' })
    assert.equal(result.status, 8, result.stderr)
    assert.equal(result.stderr, `${PREFIX}migration timed out after 0 s; nothing was restarted\n`)
    assert.ok(
      afterMigration(h.calls()).some(line => line.endsWith(MIGRATE_RM)),
      'fleetbase-migrate was not removed after the run',
    )
    assert.deepEqual(h.callsOf('systemctl').filter(line => line.includes(' restart ')), [])
  })

  test('before the time limit is a failed migration with its exit code', () => {
    h.control('run-rc', '137')
    const result = h.deploy(A, { FLEETBASE_MIGRATE_TIMEOUT: '1000' })
    assert.equal(result.status, 8, result.stderr)
    assert.equal(result.stderr, `${PREFIX}migration failed (deploy.sh exit 137); nothing was restarted\n`)
  })

  test('with exit 124 is the timeout and removes the migration container too', () => {
    h.control('run-rc', '124')
    const result = h.deploy(A, { FLEETBASE_MIGRATE_TIMEOUT: '1000' })
    assert.equal(result.status, 8, result.stderr)
    assert.match(result.stderr, /migration timed out after 1000 s; nothing was restarted/)
    assert.ok(afterMigration(h.calls()).some(line => line.endsWith(MIGRATE_RM)))
  })

  // The podman client can die while the container lives on (out-of-memory kill, a lost connection), so a
  // retry must not find it running: every non-zero exit removes it before the deploy gives up.
  for (const rc of ['1', '137']) {
    test(`a failure with exit ${rc} before the limit removes the migration container too`, () => {
      h.control('run-rc', rc)
      const result = h.deploy(A, { FLEETBASE_MIGRATE_TIMEOUT: '1000' })
      assert.equal(result.status, 8, result.stderr)
      assert.equal(result.stderr, `${PREFIX}migration failed (deploy.sh exit ${rc}); nothing was restarted\n`)
      assert.ok(afterMigration(h.calls()).some(line => line.endsWith(MIGRATE_RM)), 'fleetbase-migrate was not removed')
    })
  }

  test('a failing removal after a failed migration does not change the reported failure', () => {
    h.control('run-rc', '1')
    h.control('rm-migrate-fail')
    const result = h.deploy(A, { FLEETBASE_MIGRATE_TIMEOUT: '1000' })
    assert.equal(result.status, 8, result.stderr)
    assert.equal(result.stderr, `${PREFIX}migration failed (deploy.sh exit 1); nothing was restarted\n`)
  })

  test('a successful migration does not remove the container afterwards', () => {
    h.deployOk(A)
    assert.equal(afterMigration(h.calls()).some(line => line.endsWith(MIGRATE_RM)), false)
  })
})

describe('the pin switch', () => {
  const unitPins = unit => (unit === 'console' || unit === 'socket' ? unit : 'api')
  const expectNewPins = rel => {
    for (const unit of PINNED) {
      const kind = unitPins(unit)
      assert.equal(h.dropinText(unit), h.expectedDropin(kind, rel[kind]), unit)
    }
  }

  // The third drop-in cannot be staged, as when the disk is full part-way through.
  test('stops before any pin or link changes when a drop-in cannot be staged', () => {
    h.deployOk(A)
    mkdirSync(`${h.dropinPath('scheduler')}.new`)
    const pins = () => {
      const { dropins, prev, current, previous } = h.snapshot()
      return { dropins, prev, current, previous }
    }
    const before = pins()
    const result = h.deploy(B)
    assert.equal(result.status, 1, result.stderr)
    assert.ok(result.stderr.endsWith(`${PREFIX}cannot write the drop-in for scheduler\n`), result.stderr)
    assert.deepEqual(pins(), before)
    assert.equal(h.linkTarget('current'), h.bundleDir(A.bundle))
  })

  test('is deployed by the next run once the staging problem is gone', () => {
    h.deployOk(A)
    const blocker = `${h.dropinPath('scheduler')}.new`
    mkdirSync(blocker)
    assert.equal(h.deploy(B).status, 1)
    rmSync(blocker, { recursive: true })
    assert.equal(h.deployOk(B).stdout, targetLines(B))
    expectNewPins(B)
    assert.equal(h.dropinText('scheduler', '10-image.conf.prev'), h.expectedDropin('api', A.api))
  })

  for (const signal of ['TERM', 'INT', 'HUP']) {
    test(`a ${signal} while the pins switch does not stop it half way`, () => {
      h.deployOk(A)
      signalOnThirdMove(signal, 'new')
      const result = h.deploy(B)
      assert.equal(result.signal, null, `killed by ${result.signal}: ${result.stderr}`)
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout, targetLines(B))
      expectNewPins(B)
      for (const unit of PINNED) {
        const kind = unitPins(unit)
        assert.equal(h.dropinText(unit, '10-image.conf.prev'), h.expectedDropin(kind, A[kind]), unit)
      }
      assert.equal(h.linkTarget('current'), h.bundleDir(B.bundle))
      assert.equal(h.linkTarget('previous'), h.bundleDir(A.bundle))
    })
  }

  test('a TERM during the restart that follows still stops the deploy', () => {
    h.deployOk(A)
    // The restart signals the script: the switch must have given the signal handling back by then.
    installStub(h.dir.bin, 'systemctl', `#!/bin/bash\n[ "\${2:-}" != restart ] || kill -TERM "$PPID"\nexec '${join(FAKES, 'deploy', 'systemctl')}' "$@"\n`)
    const mark = h.calls().length
    const result = h.deploy(B)
    assert.equal(result.signal, 'SIGTERM', result.stderr)
    assert.deepEqual(h.since(mark).filter(line => line.startsWith('curl ')), [])
  })

  test('a drop-in whose image did not change still moves its previous generation', () => {
    h.deployOk(A)
    h.deployOk({ ...B, api: A.api })
    assert.equal(h.dropinText('application', '10-image.conf.prev'), h.expectedDropin('api', A.api))
    assert.equal(h.dropinText('console', '10-image.conf.prev'), h.expectedDropin('console', A.console))
    assert.equal(h.dropinText('console'), h.expectedDropin('console', B.console))
  })
})

describe('the rollback restore', () => {
  const deployTwo = () => {
    h.deployOk(A)
    h.deployOk(B)
  }

  for (const signal of ['TERM', 'INT', 'HUP']) {
    test(`a ${signal} while the previous pins are put back does not stop it half way`, () => {
      deployTwo()
      signalOnThirdMove(signal, 'prev')
      const result = h.run('rollback')
      assert.equal(result.signal, null, `killed by ${result.signal}: ${result.stderr}`)
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout, targetLines(A))
      for (const unit of PINNED) {
        const kind = unit === 'console' || unit === 'socket' ? unit : 'api'
        assert.equal(h.dropinText(unit), h.expectedDropin(kind, A[kind]), unit)
        assert.ok(absent(h.dropinPath(unit, '10-image.conf.prev')), unit)
      }
      assert.equal(h.linkTarget('current'), h.bundleDir(A.bundle))
      assert.ok(absent(join(h.dir.state, 'previous')))
    })
  }

  test('a TERM during the restart that follows still stops the rollback', () => {
    deployTwo()
    installStub(h.dir.bin, 'systemctl', `#!/bin/bash\n[ "\${2:-}" != restart ] || kill -TERM "$PPID"\nexec '${join(FAKES, 'deploy', 'systemctl')}' "$@"\n`)
    const mark = h.calls().length
    const result = h.run('rollback')
    assert.equal(result.signal, 'SIGTERM', result.stderr)
    assert.deepEqual(h.since(mark).filter(line => line.startsWith('curl ')), [])
  })

  test('an unreadable previous link fails before any drop-in is renamed', () => {
    deployTwo()
    // has_previous only tests the link; the read that follows fails.
    installStub(h.dir.bin, 'readlink', `#!/bin/bash\n[ "\${*: -1}" != "${join(h.dir.state, 'previous')}" ] || exit 1\nexec /usr/bin/readlink "$@"\n`)
    const before = h.snapshot()
    const result = h.run('rollback')
    assert.equal(result.status, 1, result.stderr)
    assert.equal(result.stderr, `${PREFIX}cannot read the previous link\n`)
    assert.deepEqual(h.snapshot(), before)
  })
})
