// The forced command when something is wrong: every refusal that must happen before a pull or a
// restart (exit 4), the migration (exit 8), the health window (exit 5). Each test says what was left
// untouched. Harness: deploy-harness.mjs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import {
  BUNDLE_DIRS,
  ENV_KEYS,
  INIT_SQL,
  PREFIX,
  REAL_TIMEOUT,
  RESTART_LINE,
  SECRET_PATTERN,
  UNITS,
  absent,
  createHarness,
  hexOf,
  ref,
  release,
  targetLines,
  writeEnv,
} from './deploy-harness.mjs'
import { everything as allOutput, mode, put } from './test-helpers.mjs'

if (!REAL_TIMEOUT) {
  console.warn('WARNING: no `timeout` or `gtimeout` on PATH: the test of exit 8 on a migration time limit is SKIPPED on this host (ubuntu-latest has timeout)')
}

let h
beforeEach(() => {
  h = createHarness()
})
afterEach(() => h.cleanup())

const A = release(1)
const B = release(2)
const NOT_RUNNING = 'api not-running\nconsole not-running\nsocket not-running\nbundle not-running\n'
// Everything that moves a service or migrates the database, and the same without the dependency start.
const lifecycle = lines => lines.filter(line => /^systemctl --user (restart|start|stop) |^timeout /.test(line))
const restartsAndMigrations = lines => lines.filter(line => /^systemctl --user (restart|stop) |^timeout /.test(line))
const pinsOf = snapshot => ({ ...snapshot, bundles: undefined, images: undefined })
const everything = result => allOutput(result, h.dir.log)

// The deploy of B must exit 4 after A is live, with a stderr that matches `expected`, and leave the pins
// and links of A alone. Nothing is migrated or restarted; unless `allowStart`, the dependencies were not
// started either. The bundle directories are the same as before, with no `.tmp` or `.tmp.tar` left over,
// unless `unpacked`: the failure came after the bundle of B passed its checks and was moved into place.
const attemptBroken = (breakIt, expected, { extraEnv, status = 4, allowStart = false, unpacked = false } = {}) => {
  h.deployOk(A)
  const before = h.snapshot()
  const mark = h.calls().length
  breakIt()
  const result = h.deploy(B, extraEnv)
  assert.equal(result.status, status, result.stderr)
  assert.match(result.stderr, expected)
  assert.equal(result.stdout, '')
  assert.deepEqual(pinsOf(h.snapshot()), pinsOf(before))
  assert.deepEqual(h.bundles(), unpacked ? [...before.bundles, hexOf(B.bundle)].sort() : before.bundles)
  const moved = allowStart ? restartsAndMigrations : lifecycle
  assert.deepEqual(moved(h.since(mark)), [], 'nothing was started, restarted or migrated')
  return { result, mark }
}

const drift = name => new RegExp(`^${PREFIX}\\S*${name.replace(/\./g, '\\.')} in the bundle differs from the installed copy: run bootstrap\\.sh from this commit\\n$`)

describe('an env that is not rendered', () => {
  // A fresh host: nothing is deployed, so the only thing that may happen is the exit.
  const refused = (breakIt, pattern) => {
    breakIt()
    const result = h.deploy(A)
    assert.equal(result.status, 4, result.stderr)
    assert.match(result.stderr, pattern)
    assert.equal(result.stdout, '')
    assert.deepEqual(h.guardedCalls(), [], 'no pull, no restart')
    assert.doesNotMatch(everything(result), SECRET_PATTERN)
  }
  const reason = file => new RegExp(`^${PREFIX}env not rendered: \\S*${file.replace(/\./g, '\\.')}: \\S`)
  const files = {
    'api-common.env': () => join(h.dir.config, 'api-common.env'),
    'api.env': () => join(h.dir.config, 'env', 'api.env'),
    'mysql.env': () => join(h.dir.config, 'env', 'mysql.env'),
    'socket.env': () => join(h.dir.config, 'env', 'socket.env'),
    'cloudflared.env': () => join(h.dir.config, 'env', 'cloudflared.env'),
    'auth.json': () => join(h.dir.config, 'registry', 'auth.json'),
    kv_version: () => join(h.dir.config, 'registry', 'kv_version'),
  }

  for (const [name, path] of Object.entries(files)) {
    test(`exits 4 before any pull when ${name} is missing`, () => {
      refused(() => rmSync(path()), reason(name))
    })
    test(`exits 4 before any pull when ${name} is empty`, () => {
      refused(() => put(path(), ''), reason(name))
    })
  }

  test('exits 4 when the env directory is missing altogether', () => {
    refused(() => rmSync(join(h.dir.config, 'env'), { recursive: true }), /^fleetbase-deploy: env not rendered: /)
  })

  for (const value of ['abc\n', '3 4\n', '3\n4\n', '-3\n', '\n']) {
    test(`exits 4 when kv_version holds ${JSON.stringify(value)}`, () => {
      refused(() => put(files.kv_version(), value, 0o640), /^fleetbase-deploy: env not rendered: /)
    })
  }

  test('exits 4 with mixed KV versions when kv_version is 4 and the env files carry 3', () => {
    refused(() => put(files.kv_version(), '4\n', 0o640), /^fleetbase-deploy: env not rendered: .*mixed KV versions/)
  })

  test('exits 4 with mixed KV versions when one env file carries 4 and the others 3', () => {
    refused(() => writeEnv(h.dir, 'socket.env', 4, ENV_KEYS['socket.env']), /^fleetbase-deploy: env not rendered: .*mixed KV versions/)
  })

  test('exits 4 when an env file has no stamp on its first line', () => {
    refused(() => put(files['api.env'](), 'APP_KEY=SENTINEL-x\nAPP_URL=SENTINEL-y\n', 0o640), reason('api.env'))
  })

  for (const [file, keys] of Object.entries(ENV_KEYS)) {
    for (const key of keys) {
      test(`exits 4 when ${file} lacks ${key}`, () => {
        refused(() => {
          const text = readFileSync(join(h.dir.config, 'env', file), 'utf8')
          put(join(h.dir.config, 'env', file), text.split('\n').filter(line => !line.startsWith(`${key}=`)).join('\n'), 0o640)
        }, reason(file))
      })
      test(`exits 4 when ${key} in ${file} has an empty value`, () => {
        refused(() => writeEnv(h.dir, file, 3, keys, { [key]: '' }), reason(file))
      })
    }
  }

  test('a complete render is accepted', () => {
    assert.equal(h.deploy(A).status, 0)
  })
})

describe('free disk before the pull', () => {
  test('exits 4 below 10 GiB with the exact message, and pulls nothing', () => {
    h.control('df-avail', '10485759')
    const result = h.deploy(A)
    assert.equal(result.status, 4, result.stderr)
    assert.equal(result.stderr, `${PREFIX}less than 10 GiB free on /var/lib/fleetbase (10485759 KiB): nothing pulled\n`)
    assert.equal(result.stdout, '')
    assert.deepEqual(h.podmanCalls(), [])
    assert.deepEqual(h.callsOf('systemctl'), [])
  })

  test('asks df about the data directory, in POSIX kilobytes', () => {
    h.deployOk(A)
    assert.deepEqual(h.callsOf('df'), [`df -Pk ${h.dir.data}`])
  })

  test('accepts exactly 10 GiB', () => {
    h.control('df-avail', '10485760')
    assert.equal(h.deploy(A).status, 0)
  })

  test('honours a lower limit from the environment', () => {
    h.control('df-avail', '99')
    const result = h.deploy(A, { FLEETBASE_MIN_FREE_KB: '100' })
    assert.equal(result.status, 4)
    assert.match(result.stderr, /\(99 KiB\): nothing pulled\n$/)
    assert.equal(h.deploy(A, { FLEETBASE_MIN_FREE_KB: '99' }).status, 0)
  })

  test('refuses on a rerun too, leaving the live version alone', () => {
    h.deployOk(A)
    h.control('df-avail', '5')
    const before = h.snapshot()
    const mark = h.calls().length
    const result = h.deploy(B)
    assert.equal(result.status, 4)
    assert.deepEqual(h.snapshot(), before)
    assert.deepEqual(h.since(mark).filter(line => /^(podman|systemctl|curl|timeout) /.test(line)), [])
  })
})

describe('an image that cannot be pulled', () => {
  test('exits 4 naming the image, stops at the first failure, and restarts nothing', () => {
    h.control('pull-fail', 'fleetbase-console')
    const result = h.deploy(A)
    assert.equal(result.status, 4, result.stderr)
    assert.match(result.stderr, new RegExp(`^${PREFIX}pull failed for ${ref('console', A.console).replace(/[.:/@]/g, '\\$&')}`))
    const pulls = h.podmanCalls().filter(line => line.includes(' pull '))
    assert.equal(pulls.length, 2, 'api pulled, console failed, the rest not tried')
    assert.deepEqual(lifecycle(h.calls()), [])
    assert.ok(absent(join(h.dir.state, 'current')))
  })

  test('puts the error of podman in the journal, not on the client', () => {
    h.control('pull-fail', 'fleetbase-deploy-bundle')
    const result = h.deploy(A)
    assert.equal(result.status, 4)
    assert.doesNotMatch(result.stderr, /connection refused/)
    assert.ok(h.logged().some(line => line.includes('connection refused')), h.logged().join('\n'))
  })

  test('leaves the live version alone when the new bundle cannot be pulled', () => {
    attemptBroken(() => h.control('pull-fail', 'fleetbase-deploy-bundle'), new RegExp(`^${PREFIX}pull failed for `))
  })

  test('exits 4 on the very first pull failing as well', () => {
    h.control('pull-fail', 'fleetbase-api')
    assert.equal(h.deploy(A).status, 4)
    assert.equal(h.podmanCalls().filter(line => line.includes(' pull ')).length, 1)
  })
})

describe('revision labels', () => {
  const MISSING = new RegExp(`^${PREFIX}an image has no org\\.opencontainers\\.image\\.revision label\\n$`)

  test('exits 4 naming the four labels when they differ', () => {
    attemptBroken(
      () => h.control('rev-fleetbase-socket', 'def5678\n'),
      new RegExp(`^${PREFIX}revision labels differ: api abc1234, console abc1234, socket def5678, bundle abc1234\\n$`),
    )
  })

  test('exits 4 saying an image has no label when the image carries none', () => {
    attemptBroken(() => rmSync(join(h.dir.stub, 'rev-fleetbase-deploy-bundle')), MISSING)
  })

  test('exits 4 saying an image has no label when the label is empty', () => {
    attemptBroken(() => h.control('rev-fleetbase-api', '\n'), MISSING)
  })

  test('exits 4 saying an image has no label when podman prints <no value> for it', () => {
    attemptBroken(() => h.control('rev-fleetbase-console', '<no value>\n'), MISSING)
  })
})

describe('a bundle that differs from the host or lacks a path', () => {
  for (const path of BUNDLE_DIRS) {
    test(`exits 4 when the bundle lacks ${path}`, () => {
      attemptBroken(() => h.makeBundle(B.bundle, { omit: path }), new RegExp(`^${PREFIX}.*${path.replace('/', '\\/')}`))
    })
  }

  for (const name of Object.keys(UNITS)) {
    test(`exits 4 naming ${name} when the bundle's copy differs from the installed unit`, () => {
      attemptBroken(() => h.makeBundle(B.bundle, { units: { ...UNITS, [name]: `${UNITS[name]}# changed\n` } }), drift(name))
    })
  }

  test('exits 4 naming the unit when a unit of the bundle is not installed', () => {
    attemptBroken(() => rmSync(join(h.dir.quadlet, 'mysql.container')), drift('mysql.container'))
  })

  test('exits 4 naming api-common.env when it differs from the installed copy', () => {
    attemptBroken(() => h.makeBundle(B.bundle, { common: 'APP_NAME=Other\n' }), drift('api-common.env'))
  })

  test('exits 4 as not rendered when the installed api-common.env is gone', () => {
    attemptBroken(() => rmSync(join(h.dir.config, 'api-common.env')), /^fleetbase-deploy: env not rendered: /)
  })

  for (const name of Object.keys(INIT_SQL)) {
    test(`exits 4 naming ${name} when it differs from the installed copy`, () => {
      attemptBroken(() => h.makeBundle(B.bundle, { sql: { [name]: 'DROP DATABASE fleetbase;\n' } }), drift(name))
    })

    test(`exits 4 naming ${name} when it is not installed`, () => {
      attemptBroken(() => rmSync(join(h.dir.config, 'mysql-initdb.d', name)), drift(name))
    })
  }

  test('drift is found after the pull and before anything restarts', () => {
    const { mark } = attemptBroken(() => h.makeBundle(B.bundle, { units: { ...UNITS, 'queue.container': 'x\n' } }), drift('queue.container'))
    assert.equal(h.since(mark).filter(line => line.startsWith('podman pull ')).length, 4)
  })

  test('an installed unit that the bundle does not carry is no drift', () => {
    put(join(h.dir.quadlet, 'redis.container'), '[Container]\nContainerName=redis\n')
    assert.equal(h.deploy(A).status, 0)
  })
})

describe('a bundle that is not plain files and directories', () => {
  const NOT_PLAIN = /^fleetbase-deploy: .*bundle/
  const attempt = (extra, expected, extraEnv) => {
    attemptBroken(() => h.makeBundle(B.bundle, { extra }), expected, { extraEnv })
  }

  test('exits 4 for a symlink inside a bundle directory, and never follows it', () => {
    const victim = join(h.dir.root, 'victim')
    put(join(victim, 'secret'), 'x\n', 0o600)
    attempt(dir => symlinkSync(victim, join(dir, 'docker-entrypoint-initdb.d', 'evil')), NOT_PLAIN)
    assert.equal(mode(join(victim, 'secret')), 0o600)
    assert.equal(mode(victim), 0o700)
  })

  test('exits 4 when a required directory is a symlink to the installed units, so a followed drift check would pass', () => {
    attempt(dir => {
      rmSync(join(dir, 'deploy', 'quadlet'), { recursive: true })
      symlinkSync(h.dir.quadlet, join(dir, 'deploy', 'quadlet'))
    }, NOT_PLAIN)
  })

  test('exits 4 for a named pipe', () => {
    attempt(dir => {
      const made = spawnSync('mkfifo', [join(dir, 'docker-entrypoint-initdb.d', 'pipe')])
      assert.equal(made.status, 0)
    }, NOT_PLAIN)
  })

  test('exits 4 for a hard-linked file', () => {
    attempt(dir => linkSync(join(dir, 'docker-entrypoint-initdb.d', '10-fleetbase-sandbox.sql'), join(dir, 'deploy', 'env', 'linked.env')), NOT_PLAIN)
  })

  test('exits 4 with the cap in the message when the bundle is larger than the cap', () => {
    attempt(() => {}, new RegExp(`^${PREFIX}the bundle is larger than 2048 bytes\\n$`), { FLEETBASE_BUNDLE_MAX_BYTES: '2048' })
  })

  test('accepts a small bundle under a one MiB cap', () => {
    assert.equal(h.deploy(A, { FLEETBASE_BUNDLE_MAX_BYTES: '1048576' }).status, 0)
  })

  test('exits 4 with the default cap of 67108864 bytes in the message for a bigger bundle', () => {
    h.makeBundle(A.bundle, { extra: dir => writeFileSync(join(dir, 'docker-entrypoint-initdb.d', 'big.bin'), Buffer.alloc(67108865)) })
    const result = h.deploy(A)
    assert.equal(result.status, 4)
    assert.equal(result.stderr, `${PREFIX}the bundle is larger than 67108864 bytes\n`)
    assert.deepEqual(lifecycle(h.calls()), [])
  })
})

// The same digest again: the bundle directory is already on disk, so nothing is unpacked, and the checks
// have to run on the directory that an earlier deploy left (the stack user owns it and can change it).
describe('a bundle directory unpacked by an earlier deploy', () => {
  const redeployBroken = (breakIt, expected) => {
    h.deployOk(A)
    const before = h.snapshot()
    const mark = h.calls().length
    breakIt()
    const result = h.deploy(A)
    assert.equal(result.status, 4, result.stderr)
    assert.match(result.stderr, expected)
    assert.equal(result.stdout, '')
    assert.deepEqual(h.snapshot(), before)
    assert.deepEqual(lifecycle(h.since(mark)), [], 'nothing was started, restarted or migrated')
    assert.equal(h.since(mark).filter(line => line.startsWith('podman create ')).length, 0, 'the bundle was not unpacked again')
  }
  const inBundle = (...parts) => join(h.bundleDir(A.bundle), ...parts)

  test('exits 4 naming the unit when an installed unit changed since the bundle was unpacked', () => {
    redeployBroken(() => put(join(h.dir.quadlet, 'queue.container'), '[Container]\nContainerName=queue\n# edited\n'), drift('queue.container'))
  })

  test('exits 4 naming api-common.env when the installed copy changed since the bundle was unpacked', () => {
    redeployBroken(() => put(join(h.dir.config, 'api-common.env'), 'APP_NAME=Other\n'), drift('api-common.env'))
  })

  for (const name of Object.keys(INIT_SQL)) {
    test(`exits 4 naming ${name} when the installed copy changed since the bundle was unpacked`, () => {
      redeployBroken(() => put(join(h.dir.config, 'mysql-initdb.d', name), 'SELECT 1;\n'), drift(name))
    })
  }

  test('exits 4 for a symlink planted in it, and never follows the link', () => {
    const victim = join(h.dir.root, 'victim')
    put(join(victim, 'secret'), 'x\n', 0o600)
    redeployBroken(() => symlinkSync(victim, inBundle('docker-entrypoint-initdb.d', 'evil')), /^fleetbase-deploy: .*bundle/)
    assert.equal(mode(join(victim, 'secret')), 0o600)
  })

  test('exits 4 for a hard link planted in it', () => {
    redeployBroken(() => linkSync(inBundle('docker-entrypoint-initdb.d', '10-fleetbase-sandbox.sql'), inBundle('deploy', 'env', 'linked.env')), /^fleetbase-deploy: .*bundle/)
  })

  test('redeploys cleanly when nothing changed', () => {
    h.deployOk(A)
    const mark = h.calls().length
    assert.equal(h.deployOk(A).stdout, targetLines(A))
    assert.equal(h.since(mark).filter(line => line.startsWith('podman create ')).length, 0)
  })
})

describe('units of the user that would shadow the installed ones', () => {
  const home = (...parts) => join(h.dir.root, 'home', ...parts)
  const xdg = (...parts) => join(h.dir.root, 'xdg', ...parts)
  const REFUSED = /^fleetbase-deploy: .*would override the installed units/

  test('exits 4 when the user Quadlet directory holds a file', () => {
    attemptBroken(() => put(home('.config', 'containers', 'systemd', 'application.container'), '[Container]\nImage=x\n'), REFUSED)
  })

  test('exits 4 when the runtime Quadlet directory holds a drop-in', () => {
    attemptBroken(() => put(xdg('containers', 'systemd', 'mysql.container.d', '99.conf'), 'x\n'), REFUSED)
  })

  for (const service of ['queue', 'scheduler', 'fleetbase-network', 'cloudflared']) {
    test(`exits 4 when the config home holds ${service}.service`, () => {
      attemptBroken(() => put(home('.config', 'systemd', 'user', `${service}.service`), 'x\n'), REFUSED)
    })
  }

  test('exits 4 when the runtime directory holds a drop-in directory of a stack service', () => {
    attemptBroken(() => put(xdg('systemd', 'user', 'redis.service.d', 'override.conf'), 'x\n'), REFUSED)
  })

  test('a user service of another name, and transient units, are left alone', () => {
    put(home('.config', 'systemd', 'user', 'other.service'), '[Service]\n')
    put(xdg('systemd', 'transient', 'abc123.timer'), '[Timer]\n')
    assert.equal(h.deploy(A).status, 0)
  })

  test('an empty user Quadlet directory is fine', () => {
    mkdirSync(home('.config', 'containers', 'systemd'), { recursive: true })
    assert.equal(h.deploy(A).status, 0)
  })
})

describe('dependencies that do not start', () => {
  test('exits 4 when systemctl start fails, before the migration and any restart', () => {
    attemptBroken(() => h.control('start-fail'), /^fleetbase-deploy: dependencies did not start/, { allowStart: true, unpacked: true })
  })

  for (const unit of ['redis.service', 'mailpit.service', 'mysql.service']) {
    test(`exits 4 naming ${unit} when it is not active after the start`, () => {
      attemptBroken(() => h.control('inactive', `${unit}\n`), new RegExp(`^${PREFIX}dependencies did not start: .*${unit.replace('.', '\\.')}`), { allowStart: true, unpacked: true })
    })
  }

  test('exits 4 before starting anything when daemon-reload fails', () => {
    attemptBroken(() => h.control('fail-reload'), new RegExp(`^${PREFIX}dependencies did not start: daemon-reload failed\\n$`), { unpacked: true })
  })
})

describe('a migration that fails', () => {
  test('exits 8 with the exit code of deploy.sh, restarts nothing and keeps the pins and status', () => {
    h.deployOk(A)
    const before = h.snapshot()
    const mark = h.calls().length
    h.control('run-rc', '17')
    const result = h.deploy(B)
    assert.equal(result.status, 8, result.stderr)
    assert.equal(result.stderr, `${PREFIX}migration failed (deploy.sh exit 17); nothing was restarted\n`)
    assert.equal(result.stdout, '')
    assert.deepEqual(pinsOf(h.snapshot()), pinsOf(before))
    assert.deepEqual(h.since(mark).filter(line => line.startsWith('systemctl --user restart ')), [])
    assert.equal(h.run('status').stdout, targetLines(A))
  })

  test('reports exit 1 as exit 1', () => {
    h.control('run-rc', '1')
    const result = h.deploy(A)
    assert.equal(result.status, 8)
    assert.equal(result.stderr, `${PREFIX}migration failed (deploy.sh exit 1); nothing was restarted\n`)
  })

  test('on a first deploy leaves no pin and no link, and status shows nothing running', () => {
    h.control('run-rc', '1')
    assert.equal(h.deploy(A).status, 8)
    for (const unit of ['application', 'queue', 'scheduler', 'console', 'socket']) assert.ok(absent(h.dropinPath(unit)), unit)
    assert.ok(absent(join(h.dir.state, 'current')))
    const status = h.run('status')
    assert.equal(status.status, 1)
    assert.equal(status.stdout, NOT_RUNNING)
    assert.deepEqual(lifecycle(h.calls()).filter(line => line.includes('restart')), [])
  })

  test('prunes nothing, as only a healthy deploy prunes', () => {
    h.control('run-rc', '1')
    h.deploy(A)
    assert.deepEqual(h.calls().filter(line => /podman (images|rmi)/.test(line)), [])
  })

  test('is followed by a deploy that works once the migration is fixed', () => {
    h.control('run-rc', '1')
    assert.equal(h.deploy(A).status, 8)
    h.uncontrol('run-rc')
    assert.equal(h.deployOk(A).stdout, targetLines(A))
  })

  test('exits 8 when the migration hits the time limit, killing the container', { skip: !REAL_TIMEOUT && 'SKIPPED: no timeout or gtimeout command on this host, so no time limit can apply' }, () => {
    h.deployOk(A)
    const before = h.snapshot()
    const mark = h.calls().length
    h.control('run-hang')
    const started = Date.now()
    const result = h.deploy(B, { FLEETBASE_MIGRATE_TIMEOUT: '1' })
    assert.equal(result.status, 8, result.stderr)
    assert.equal(result.stderr, `${PREFIX}migration timed out after 1 s; nothing was restarted\n`)
    assert.equal(result.stdout, '')
    assert.ok(Date.now() - started < 25000, 'the kill-after grace of 30 s was not needed')
    assert.deepEqual(pinsOf(h.snapshot()), pinsOf(before))
    assert.deepEqual(h.since(mark).filter(line => line.startsWith('systemctl --user restart ')), [])
    assert.equal(h.run('status').stdout, targetLines(A))
  })
})

describe('a health check that fails after the pins moved', () => {
  const failApi = (count = 1000) => h.control('fail-18000', String(count))
  const apiProbes = () => h.callsOf('curl').filter(line => line.endsWith(':18000/health')).length

  test('exits 5, keeps the new version in place and prunes nothing', () => {
    h.deployOk(A)
    const stale = release(0)
    h.control('images', `${h.images().join('\n')}\n${ref('api', stale.api)}\n${ref('console', stale.console)}\n`)
    mkdirSync(join(h.dir.state, 'bundles', stale.bundle.slice(7)), { recursive: true })
    const imagesBefore = h.images()
    failApi()
    const mark = h.calls().length
    const result = h.deploy(B)
    assert.equal(result.status, 5, result.stderr)
    assert.equal(result.stderr, `${PREFIX}health check failed; the new version is left in place\n`)
    assert.equal(result.stdout, '')
    assert.equal(h.dropinText('application'), h.expectedDropin('api', B.api))
    assert.equal(h.dropinText('application', '10-image.conf.prev'), h.expectedDropin('api', A.api))
    assert.equal(h.linkTarget('current'), h.bundleDir(B.bundle))
    assert.equal(h.linkTarget('previous'), h.bundleDir(A.bundle))
    assert.equal(h.since(mark).some(line => /podman (rmi|images|image prune)/.test(line)), false)
    assert.equal(h.images().length, imagesBefore.length + 4, 'only the four pulled images were added')
    assert.ok(h.bundles().includes(stale.bundle.slice(7)))
    assert.equal(h.since(mark).filter(line => line === RESTART_LINE).length, 1)
    assert.ok(h.logged().some(line => /^deploy( uat)? failed \(exit 5\)$/.test(line)))
  })

  test('is not rolled back by itself; rollback then restores the previous four digests, and a second one exits 7', () => {
    h.deployOk(A)
    failApi()
    assert.equal(h.deploy(B).status, 5)
    h.uncontrol('fail-18000')
    const rollback = h.run('rollback')
    assert.equal(rollback.status, 0, rollback.stderr)
    assert.equal(rollback.stdout, targetLines(A))
    assert.equal(h.run('status').stdout, targetLines(A))
    const second = h.run('rollback')
    assert.equal(second.status, 7)
    assert.equal(second.stderr, `${PREFIX}refused: no previous version\n`)
  })

  test('probes the api once per round, for as many rounds as the window allows', () => {
    failApi()
    h.deploy(A, { FLEETBASE_HEALTH_RETRIES: '3' })
    assert.equal(apiProbes(), 3)
  })

  test('gives the new version 60 rounds by default', () => {
    failApi()
    const result = h.deploy(A, { FLEETBASE_HEALTH_RETRIES: undefined })
    assert.equal(result.status, 5, result.stderr)
    assert.equal(apiProbes(), 60)
  })

  test('pauses for the health delay between rounds and not after the last one', () => {
    h.fakeSleep()
    failApi()
    const result = h.deploy(A, { FLEETBASE_HEALTH_RETRIES: '3', FLEETBASE_HEALTH_DELAY: '7' })
    assert.equal(result.status, 5, result.stderr)
    assert.deepEqual(h.callsOf('sleep'), ['sleep 7', 'sleep 7'])
  })

  test('pauses 5 seconds between rounds by default', () => {
    h.fakeSleep()
    failApi()
    const result = h.deploy(A, { FLEETBASE_HEALTH_DELAY: undefined })
    assert.equal(result.status, 5, result.stderr)
    assert.deepEqual(h.callsOf('sleep'), ['sleep 5'])
  })

  test('does not pause when the first round is healthy', () => {
    h.fakeSleep()
    h.deployOk(A, { FLEETBASE_HEALTH_DELAY: '5' })
    assert.deepEqual(h.callsOf('sleep'), [])
  })

  test('exits 5 without restarting when the second daemon-reload fails', () => {
    h.control('fail-reload', '2')
    const result = h.deploy(A)
    assert.equal(result.status, 5, result.stderr)
    assert.equal(result.stderr, `${PREFIX}health check failed; the new version is left in place\n`)
    assert.equal(h.dropinText('application'), h.expectedDropin('api', A.api))
    assert.equal(h.calls().includes(RESTART_LINE), false, 'the units were not restarted')
    assert.deepEqual(h.callsOf('curl'), [])
  })

  test('passes when the api answers again before the window ends', () => {
    failApi(1)
    const result = h.deploy(A, { FLEETBASE_HEALTH_RETRIES: '3' })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(apiProbes(), 2)
  })

  test('fails when the api answers with a body that does not say ok', () => {
    h.control('api-body', '{"status":"starting"}\n')
    const result = h.deploy(A)
    assert.equal(result.status, 5, result.stderr)
  })

  for (const [name, setup] of Object.entries({
    console: () => h.control('fail-18001', '1000'),
    socket: () => h.control('fail-18002', '1000'),
    mysql: () => h.control('fail-mysql'),
    redis: () => h.control('fail-redis'),
  })) {
    test(`exits 5 when the ${name} probe fails`, () => {
      setup()
      assert.equal(h.deploy(A).status, 5)
    })
  }

  test('exits 5 when systemctl restart itself fails, without probing', () => {
    h.control('restart-fail')
    const result = h.deploy(A)
    assert.equal(result.status, 5, result.stderr)
    assert.equal(result.stderr, `${PREFIX}health check failed; the new version is left in place\n`)
    assert.deepEqual(h.callsOf('curl'), [])
  })

  test('exits 5 when the probes answer but the running containers are not the deployed images', () => {
    h.control('containers-stale')
    const old = release(9)
    for (const unit of ['application', 'queue', 'scheduler']) h.control(`container-${unit}`, `true ${ref('api', old.api)}\n`)
    h.control('container-console', `true ${ref('console', old.console)}\n`)
    h.control('container-socket', `true ${ref('socket', old.socket)}\n`)
    const result = h.deploy(A)
    assert.equal(result.status, 5, result.stderr)
  })

  test('is followed by rollback exit 7 when there was nothing before', () => {
    failApi()
    assert.equal(h.deploy(A).status, 5)
    h.uncontrol('fail-18000')
    assert.equal(h.run('rollback').status, 7)
  })
})
