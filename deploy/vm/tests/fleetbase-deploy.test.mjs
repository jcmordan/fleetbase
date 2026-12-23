// The forced command deploy/vm/fleetbase-deploy: what it accepts, and what a healthy deploy does, in
// which order, with which exact commands. The failure paths are in fleetbase-deploy-failures.test.mjs,
// rollback and pruning in fleetbase-deploy-rollback.test.mjs, status and health in
// fleetbase-deploy-status.test.mjs. Harness: deploy-harness.mjs.
import assert from 'node:assert/strict'
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import {
  AUTH_SENTINEL,
  DEP_UNITS,
  INIT_SQL,
  PINNED,
  PREFIX,
  REFUSED_INPUT,
  RESTART_LINE,
  SCRIPT,
  SECRET_PATTERN,
  hexOf,
  phases,
  ref,
  release,
  targetLines,
  withoutPin,
  createHarness,
} from './deploy-harness.mjs'
import { everything as allOutput, mode, put, readLines } from './test-helpers.mjs'

let h
beforeEach(() => {
  h = createHarness()
})
afterEach(() => h.cleanup())

const A = release(1)
const B = release(2)

describe('refused input', () => {
  const GOOD = `${A.api} ${A.console} ${A.socket} ${A.bundle}`
  const CASES = {
    'a non-hex digest': `deploy uat sha256:XYZ ${A.console} ${A.socket} ${A.bundle}`,
    'a 63-hex digest': `deploy uat sha256:${'a'.repeat(63)} ${A.console} ${A.socket} ${A.bundle}`,
    'a 65-hex digest': `deploy uat sha256:${'a'.repeat(65)} ${A.console} ${A.socket} ${A.bundle}`,
    'a tag instead of a digest': `deploy uat tag:latest ${A.console} ${A.socket} ${A.bundle}`,
    'a fifth digest': `deploy uat ${GOOD} ${A.api}`,
    'only three digests': `deploy uat ${A.api} ${A.console} ${A.socket}`,
    'only two digests': `deploy uat ${A.api} ${A.console}`,
    'no digest': 'deploy uat',
    'no environment': 'deploy',
    'a semicolon': `deploy uat ${GOOD}; id`,
    'a command substitution': `deploy uat $(id) ${A.console} ${A.socket} ${A.bundle}`,
    'a backtick': `deploy uat \`id\` ${A.console} ${A.socket} ${A.bundle}`,
    'a pipe': `deploy uat ${GOOD} | cat`,
    'a newline': `deploy uat ${GOOD}\nstatus`,
    'uppercase hex': `deploy uat sha256:${'A'.repeat(64)} ${A.console} ${A.socket} ${A.bundle}`,
    'an uppercase verb': `Deploy uat ${GOOD}`,
    'an uppercase environment': `deploy UAT ${GOOD}`,
    'an empty command': '',
    'an unknown verb': 'bash',
    scp: 'scp -t /',
    sftp: 'sftp',
    'internal-sftp': 'internal-sftp',
    'the prod environment word': `deploy prod ${GOOD}`,
    'another environment word': `deploy dev ${GOOD}`,
    'a glob': 'deploy uat * * * *',
    'arguments after status': 'status now',
    'arguments after health': 'health now',
    'arguments after rollback': 'rollback now',
    'an environment after status': 'status uat',
    'a non-ASCII character': 'status é',
    'a line of 321 bytes': `deploy uat ${GOOD}${' '.repeat(23)}`,
  }

  for (const [name, command] of Object.entries(CASES)) {
    test(`exits 2 and runs no tool for ${name}`, () => {
      const result = h.run(command)
      assert.equal(result.status, 2, result.stderr)
      assert.equal(result.stderr, REFUSED_INPUT)
      assert.equal(result.stdout, '')
      assert.deepEqual(h.guardedCalls(), [])
      assert.deepEqual(h.callsOf('flock'), [])
    })
  }

  // A full deploy line is 298 bytes; trailing spaces do not change what it parses to, so they pad it to the
  // limit exactly, and one byte over.
  test('accepts a deploy line of exactly 320 bytes', () => {
    const command = `deploy uat ${GOOD}${' '.repeat(22)}`
    assert.equal(Buffer.byteLength(command), 320)
    assert.equal(Buffer.byteLength(CASES['a line of 321 bytes']), 321, 'the refused case is one byte over')
    h.makeBundle(A.bundle)
    const result = h.run(command)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, targetLines(A))
  })

  test('exits 2 and runs no tool when the command is unset', () => {
    const result = h.run(undefined)
    assert.equal(result.status, 2)
    assert.equal(result.stderr, REFUSED_INPUT)
    assert.deepEqual(h.guardedCalls(), [])
  })

  test('never echoes the refused input to the client or the journal', () => {
    const result = h.run('deploy uat $(echo leaked-9d41)')
    assert.equal(result.status, 2)
    assert.doesNotMatch(result.stdout + result.stderr, /leaked-9d41/)
    assert.doesNotMatch(readFileSync(h.dir.log, 'utf8'), /leaked-9d41/)
  })
})

describe('host environment and user', () => {
  test('refuses a deploy on a host whose environment file does not say uat, running no tool', () => {
    put(join(h.dir.config, 'environment'), 'prod\n')
    const result = h.run(`deploy uat ${A.api} ${A.console} ${A.socket} ${A.bundle}`)
    assert.equal(result.status, 2)
    assert.equal(result.stderr, `${PREFIX}refused: this host is prod, not uat\n`)
    assert.deepEqual(h.guardedCalls(), [])
  })

  test('refuses a deploy when the first line of the environment file is something else, even with uat below', () => {
    put(join(h.dir.config, 'environment'), 'staging\nuat\n')
    const result = h.run(`deploy uat ${A.api} ${A.console} ${A.socket} ${A.bundle}`)
    assert.equal(result.status, 2)
    assert.equal(result.stderr, `${PREFIX}refused: this host is staging, not uat\n`)
    assert.deepEqual(h.guardedCalls(), [])
  })

  test('refuses a deploy on a host with no environment file', () => {
    rmSync(join(h.dir.config, 'environment'))
    const result = h.run(`deploy uat ${A.api} ${A.console} ${A.socket} ${A.bundle}`)
    assert.equal(result.status, 2)
    assert.match(result.stderr, /^fleetbase-deploy: refused: /)
    assert.deepEqual(h.guardedCalls(), [])
  })

  const VERBS = ['status', 'health', 'rollback', `deploy uat ${A.api} ${A.console} ${A.socket} ${A.bundle}`]

  test('refuses every verb on a host with no registry file, before any podman call', () => {
    rmSync(join(h.dir.config, 'image-registry'))
    for (const command of VERBS) {
      const result = h.run(command)
      assert.equal(result.status, 2, command)
      assert.equal(result.stderr, `${PREFIX}refused: no registry file ${join(h.dir.config, 'image-registry')}\n`, command)
      assert.equal(result.stdout, '', command)
    }
    assert.deepEqual(h.guardedCalls(), [])
    assert.deepEqual(h.callsOf('flock'), [])
  })

  const BAD_REGISTRIES = {
    'an empty file': '',
    'no port': 'registry.example.internal\n',
    'port 0': 'registry.example.internal:0\n',
    'port 65536': 'registry.example.internal:65536\n',
    'uppercase letters': 'Registry.example.internal:5000\n',
    'a path': 'registry.example.internal:5000/evil\n',
    'a scheme': 'https://registry.example.internal:5000\n',
    'two lines': 'registry.example.internal:5000\nregistry.other.test:5000\n',
    'a glob': 'registry.*:5000\n',
  }
  for (const [title, content] of Object.entries(BAD_REGISTRIES)) {
    test(`refuses every verb when the registry file holds ${title}, before any podman call`, () => {
      put(join(h.dir.config, 'image-registry'), content)
      for (const command of VERBS) {
        const result = h.run(command)
        assert.equal(result.status, 2, command)
        assert.match(result.stderr, /^fleetbase-deploy: refused: \S*image-registry must hold one line <host>:<port>\n$/, command)
      }
      assert.deepEqual(h.guardedCalls(), [])
    })
  }

  test('pulls and pins the images from the registry the file names', () => {
    const other = 'registry.other.test:5443'
    put(join(h.dir.config, 'image-registry'), `${other}\n`)
    h.deployOk(A)
    const pulls = h.podmanCalls().map(withoutPin).filter(line => line.startsWith('podman pull '))
    assert.equal(pulls.length, 4, pulls.join('\n'))
    for (const line of pulls) assert.ok(line.includes(` ${other}/fleetbase-`), line)
    assert.equal(h.dropinText('console'), `[Container]\nImage=${other}/fleetbase-console@${A.console}\n`)
  })

  test('refuses to run as root, for every verb, and runs no tool', () => {
    for (const command of ['status', 'health', 'rollback', `deploy uat ${A.api} ${A.console} ${A.socket} ${A.bundle}`]) {
      const result = h.run(command, { STUB_UID: '0' })
      assert.equal(result.status, 2, command)
      assert.match(result.stderr, /^fleetbase-deploy: refused: .*root/, command)
      assert.equal(result.stdout, '', command)
    }
    assert.deepEqual(h.guardedCalls(), [])
  })

  test('the script is executable and starts with a bash shebang', () => {
    assert.ok((statSync(SCRIPT).mode & 0o111) !== 0)
    assert.equal(readFileSync(SCRIPT, 'utf8').split('\n')[0], '#!/bin/bash')
  })

  test('a setting that is not a number exits 1 before any tool runs, for every verb', () => {
    for (const name of [
      'FLEETBASE_LOCK_WAIT',
      'FLEETBASE_HEALTH_RETRIES',
      'FLEETBASE_HEALTH_DELAY',
      'FLEETBASE_BUNDLE_MAX_BYTES',
      'FLEETBASE_MIN_FREE_KB',
      'FLEETBASE_MIGRATE_TIMEOUT',
    ]) {
      for (const command of ['status', 'health', 'rollback', `deploy uat ${A.api} ${A.console} ${A.socket} ${A.bundle}`]) {
        const result = h.run(command, { [name]: 'abc' })
        assert.equal(result.status, 1, `${name} ${command}: ${result.stderr}`)
        assert.match(result.stderr, /^fleetbase-deploy: /, name)
        assert.equal(result.stdout, '', name)
      }
    }
    assert.deepEqual(h.guardedCalls(), [])
  })

  test('a negative, fractional or exponent setting is not a number either', () => {
    for (const value of ['-1', '1.5', '1e3']) {
      const result = h.run('status', { FLEETBASE_HEALTH_RETRIES: value })
      assert.equal(result.status, 1, JSON.stringify(value))
    }
    assert.deepEqual(h.guardedCalls(), [])
  })
})

describe('a deploy of four new digests', () => {
  test('prints the four target pins and nothing on stderr', () => {
    const result = h.deploy(A)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, '')
    assert.equal(result.stdout, targetLines(A))
  })

  test('pulls the four images by digest, api first, with the registry auth file', () => {
    h.deployOk(A)
    const auth = join(h.dir.config, 'registry', 'auth.json')
    assert.deepEqual(
      h.podmanCalls().filter(line => line.startsWith('podman pull ')),
      ['api', 'console', 'socket', 'bundle'].map(kind => `podman pull --quiet --authfile ${auth} ${ref(kind, A[kind])}`),
    )
  })

  test('works in the contract order: pull, labels, unpack, start dependencies, migrate, restart, probe, prune', () => {
    h.deployOk(A)
    assert.deepEqual(phases(h.calls()), ['pull', 'labels', 'unpack', 'start-dependencies', 'migrate', 'restart', 'probe', 'prune'])
  })

  test('starts the dependencies with one systemctl call naming the seven units, after a daemon-reload', () => {
    h.deployOk(A)
    const calls = h.callsOf('systemctl')
    const start = calls.indexOf(`systemctl --user start ${DEP_UNITS}`)
    assert.ok(start > 0, calls.join('\n'))
    assert.equal(calls[start - 1], 'systemctl --user daemon-reload')
  })

  test('checks that redis, mailpit and mysql are active after starting them', () => {
    h.deployOk(A)
    const checks = h.callsOf('systemctl').filter(line => line.startsWith('systemctl --user is-active')).join('\n')
    for (const unit of ['redis.service', 'mailpit.service', 'mysql.service']) assert.ok(checks.includes(unit), checks)
  })

  test('runs the migration once, in a one-shot container of the new api image, under timeout', () => {
    h.deployOk(A)
    const timeouts = h.callsOf('timeout')
    assert.equal(timeouts.length, 1)
    const config = h.dir.config
    // The raw line: the contract fixes this command and it carries no --log-level pin.
    assert.equal(
      timeouts[0],
      [
        'timeout --kill-after=30s 1800 podman run --rm --name fleetbase-migrate --pull=never --network fleetbase',
        `--env-file ${config}/api-common.env --env-file ${config}/env/api.env`,
        '--volume fleetbase-api-extensions:/fleetbase/api/extensions --volume fleetbase-storage-app:/fleetbase/api/storage/app',
        `--stop-timeout 30 ${ref('api', A.api)} sh ./deploy.sh`,
      ].join(' '),
    )
  })

  test('removes a leftover migration container first, and a failing removal does not stop the deploy', () => {
    h.control('rm-migrate-fail')
    h.deployOk(A)
    const calls = h.calls().map(withoutPin)
    const removal = calls.indexOf('podman rm -f fleetbase-migrate')
    assert.ok(removal >= 0, calls.join('\n'))
    assert.ok(removal < calls.findIndex(line => line.startsWith('timeout ')))
  })

  test('uses the migration timeout of the environment', () => {
    h.deployOk(A, { FLEETBASE_MIGRATE_TIMEOUT: '77' })
    assert.match(h.callsOf('timeout')[0], /^timeout --kill-after=30s 77 podman /)
  })

  test('sends the output of the migration to the journal with a migrate: prefix, never to the client', () => {
    const result = h.deployOk(A)
    assert.doesNotMatch(result.stdout + result.stderr, /migrate-(stdout|stderr)-line/)
    const lines = h.logged()
    assert.ok(lines.includes('migrate: migrate-stdout-line'), lines.join('\n'))
    assert.ok(lines.includes('migrate: migrate-stderr-line'), lines.join('\n'))
  })

  test('pins the three api units to the api digest, console and socket to theirs, with no previous file the first time', () => {
    h.deployOk(A)
    for (const unit of ['application', 'queue', 'scheduler']) assert.equal(h.dropinText(unit), h.expectedDropin('api', A.api), unit)
    assert.equal(h.dropinText('console'), h.expectedDropin('console', A.console))
    assert.equal(h.dropinText('socket'), h.expectedDropin('socket', A.socket))
    for (const unit of PINNED) assert.equal(existsSync(h.dropinPath(unit, '10-image.conf.prev')), false, unit)
  })

  test('reloads systemd and restarts exactly the five units, in one call', () => {
    h.deployOk(A)
    const restarts = h.callsOf('systemctl').filter(line => / (restart|stop|start|reload-or-restart|try-restart) /.test(line))
    assert.deepEqual(restarts, [`systemctl --user start ${DEP_UNITS}`, RESTART_LINE])
    const reload = h.callsOf('systemctl').lastIndexOf('systemctl --user daemon-reload')
    assert.ok(reload < h.callsOf('systemctl').indexOf(RESTART_LINE), 'the last reload comes before the restart')
  })

  test('probes the api, console and socket on the loopback ports and pings mysql and redis', () => {
    h.deployOk(A)
    const calls = h.calls().map(withoutPin)
    for (const expected of [
      'curl -fsS --max-time 10 http://127.0.0.1:18000/health',
      'curl -fsS --max-time 10 -o /dev/null http://127.0.0.1:18001/',
      'curl -fsS --max-time 10 -o /dev/null http://127.0.0.1:18002/health-check',
      'podman exec mysql mysqladmin ping -h 127.0.0.1 --silent',
      'podman exec redis redis-cli ping',
    ]) {
      assert.ok(calls.includes(expected), `${expected}\n${calls.join('\n')}`)
    }
  })

  test('extracts the bundle into a digest directory, readable by all, and points current at it', () => {
    h.deployOk(A)
    const dir = h.bundleDir(A.bundle)
    for (const path of ['deploy/quadlet', 'deploy/env', 'docker-entrypoint-initdb.d']) assert.ok(statSync(join(dir, path)).isDirectory(), path)
    assert.deepEqual(readdirSync(join(dir, 'docker-entrypoint-initdb.d')).sort(), Object.keys(INIT_SQL).sort())
    // The fixture directories are 0700 and its files 0600, so this proves the script opens them up.
    for (const path of ['', 'deploy', 'deploy/quadlet', 'docker-entrypoint-initdb.d']) assert.equal(mode(join(dir, path)) & 0o055, 0o055, path)
    for (const name of Object.keys(INIT_SQL)) {
      const sql = join(dir, 'docker-entrypoint-initdb.d', name)
      assert.equal(mode(sql) & 0o044, 0o044, name)
      assert.equal(mode(sql) & 0o022, 0, name)
    }
    assert.deepEqual(readdirSync(join(h.dir.state, 'bundles')), [hexOf(A.bundle)])
    assert.equal(h.linkTarget('current'), dir)
    assert.equal(lstatSync(join(h.dir.state, 'previous'), { throwIfNoEntry: false }), undefined)
  })

  test('defaults XDG_RUNTIME_DIR from the user id for systemctl and podman', () => {
    h.deployOk(A, { XDG_RUNTIME_DIR: undefined, STUB_UID: '4242' })
    const seen = readLines(join(h.dir.stub, 'xdg.log'))
    assert.deepEqual([...new Set(seen.map(line => line.split(' ')[0]))].sort(), ['podman', 'systemctl'])
    for (const line of seen) assert.match(line, / \/run\/user\/4242$/)
  })

  test('writes one journal line with the verb and the outcome', () => {
    h.deployOk(A)
    const own = h.logged().filter(line => !/^(migrate|podman [a-z]+): /.test(line))
    assert.equal(own.length, 1, own.join('\n'))
    assert.match(own[0], /^deploy( uat)? ok$/)
  })

  test('pins every podman call to --log-level=warn, the migration run excepted', () => {
    h.deployOk(A)
    assert.ok(h.podmanCalls().length > 10)
    const unpinned = h.noLogLevelCalls().filter(line => !line.startsWith('podman run '))
    assert.deepEqual(unpinned, [])
  })

  test('never names cloudflared, and never stops, restarts or starts mysql, redis or mailpit by itself', () => {
    h.deployOk(A)
    h.deployOk(B)
    assert.deepEqual(h.calls().filter(line => /cloudflared/.test(line)), [])
    const lifecycle = h.callsOf('systemctl').filter(line => / (stop|restart|try-restart|reload-or-restart|kill) /.test(line))
    for (const line of lifecycle) assert.equal(line, RESTART_LINE)
  })
})

describe('the lock', () => {
  test('is taken first, on descriptor 9, for the time the environment gives', () => {
    h.deployOk(A, { FLEETBASE_LOCK_WAIT: '7' })
    assert.equal(h.callsOf('flock')[0], 'flock -w 7 9')
    const first = h.calls().findIndex(line => /^(podman|systemctl|curl|timeout) /.test(line))
    assert.ok(h.calls().indexOf('flock -w 7 9') < first)
  })

  test('is waited for 300 seconds by default, once per deploy', () => {
    h.deployOk(A)
    assert.deepEqual(h.callsOf('flock').filter(line => line === 'flock -w 300 9'), ['flock -w 300 9'])
  })

  test('is a file in the state directory unless the environment names another', () => {
    h.deployOk(A)
    assert.ok(existsSync(join(h.dir.state, 'deploy.lock')))
    const other = join(h.dir.root, 'elsewhere.lock')
    h.deployOk(B, { FLEETBASE_LOCK_FILE: other })
    assert.ok(existsSync(other))
  })

  test('exits 3 without touching podman, systemctl or curl when it is not taken', () => {
    h.control('flock-fail')
    const result = h.deploy(A)
    assert.equal(result.status, 3)
    assert.equal(result.stderr, `${PREFIX}another deploy holds the lock\n`)
    assert.equal(result.stdout, '')
    assert.deepEqual(h.guardedCalls(), [])
    assert.ok(h.logged().some(line => /^deploy( uat)? failed \(exit 3\)$/.test(line)), h.logged().join('\n'))
  })

  test('is also needed by rollback, which exits 3 the same way', () => {
    h.deployOk(A)
    h.deployOk(B)
    h.control('flock-fail')
    const before = h.calls().length
    const result = h.run('rollback')
    assert.equal(result.status, 3)
    assert.equal(result.stderr, `${PREFIX}another deploy holds the lock\n`)
    assert.deepEqual(h.since(before).filter(line => /^(podman|systemctl|curl|timeout) /.test(line)), [])
  })

  test('is not needed by status or health', () => {
    h.deployOk(A)
    const before = h.calls().length
    h.run('status')
    h.run('health')
    assert.deepEqual(h.since(before).filter(line => line.startsWith('flock ')), [])
  })
})

describe('a deploy after another', () => {
  test('keeps the previous pins and bundle as the previous files and links', () => {
    h.deployOk(A)
    const result = h.deployOk(B)
    assert.equal(result.stdout, targetLines(B))
    for (const unit of ['application', 'queue', 'scheduler']) {
      assert.equal(h.dropinText(unit), h.expectedDropin('api', B.api), unit)
      assert.equal(h.dropinText(unit, '10-image.conf.prev'), h.expectedDropin('api', A.api), unit)
    }
    assert.equal(h.dropinText('console', '10-image.conf.prev'), h.expectedDropin('console', A.console))
    assert.equal(h.dropinText('socket', '10-image.conf.prev'), h.expectedDropin('socket', A.socket))
    assert.equal(h.linkTarget('current'), h.bundleDir(B.bundle))
    assert.equal(h.linkTarget('previous'), h.bundleDir(A.bundle))
  })

  test('redeploying the same digests rotates nothing, but migrates, restarts and probes again', () => {
    h.deployOk(A)
    h.deployOk(B)
    const before = h.calls().length
    const result = h.deployOk(B)
    assert.equal(result.stdout, targetLines(B))
    assert.equal(h.dropinText('application', '10-image.conf.prev'), h.expectedDropin('api', A.api))
    assert.equal(h.dropinText('socket', '10-image.conf.prev'), h.expectedDropin('socket', A.socket))
    assert.equal(h.linkTarget('previous'), h.bundleDir(A.bundle))
    assert.equal(h.linkTarget('current'), h.bundleDir(B.bundle))
    const again = h.since(before)
    assert.equal(again.filter(line => line.startsWith('timeout ')).length, 1, 'the migration runs on every deploy')
    assert.ok(again.includes(RESTART_LINE))
    assert.ok(again.some(line => line.startsWith('curl ')))
  })
})

describe('secrets', () => {
  const everything = result => allOutput(result, h.dir.log)

  test('the registry auth file and the env values reach no output, no journal line and no call', () => {
    h.control('pull-fail', 'fleetbase-console')
    const failed = h.deploy(A)
    h.uncontrol('pull-fail')
    const ok = h.deploy(A)
    assert.equal(failed.status, 4)
    assert.equal(ok.status, 0)
    for (const result of [failed, ok]) assert.doesNotMatch(everything(result), SECRET_PATTERN)
    assert.doesNotMatch(readFileSync(h.dir.log, 'utf8'), new RegExp(AUTH_SENTINEL))
  })

  test('a refused env file prints its name and reason, never a value', () => {
    put(join(h.dir.config, 'env', 'mysql.env'), 'FLEETBASE_KV_VERSION=3\nMYSQL_ROOT_PASSWORD=SENTINEL-root-left-over\nMYSQL_PASSWORD=\n', 0o640)
    const result = h.deploy(A)
    assert.equal(result.status, 4)
    assert.match(result.stderr, /^fleetbase-deploy: env not rendered: /)
    assert.doesNotMatch(everything(result), SECRET_PATTERN)
  })

  test('a failed migration and a failed health check print no secret either', () => {
    h.control('run-rc', '1')
    const migration = h.deploy(A)
    h.uncontrol('run-rc')
    h.control('fail-18000', '1000')
    const health = h.deploy(A)
    assert.equal(migration.status, 8)
    assert.equal(health.status, 5)
    for (const result of [migration, health]) assert.doesNotMatch(everything(result), SECRET_PATTERN)
  })
})
