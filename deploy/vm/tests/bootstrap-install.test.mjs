// deploy/vm/bootstrap.sh: what a real run writes under INSTALL_ROOT, with which modes and owners (the
// chown calls are logged by a fake, the modes are real). Refusals and the dry run are in
// bootstrap.test.mjs. Harness: bootstrap-harness.mjs.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { BAO_ADDR, CERT, HOSTS, IMAGES, KEY_LINE, REGISTRY, TUNNEL, createBootstrap, withFlag } from './bootstrap-harness.mjs'
import { REPO_ROOT, fullMode, mode, put, treeState } from './test-helpers.mjs'

let b
beforeEach(() => {
  b = createBootstrap()
})
afterEach(() => b.cleanup())

const UNITS = [
  'fleetbase.network',
  'mysql-data.volume',
  'api-extensions.volume',
  'storage-app.volume',
  'mysql.container',
  'redis.container',
  'mailpit.container',
  'application.container',
  'queue.container',
  'scheduler.container',
  'console.container',
  'socket.container',
  'cloudflared.container',
]
const VALIDATED = ['fleetbase.network', 'mysql-data.volume', 'api-extensions.volume', 'storage-app.volume', 'mysql.container', 'redis.container', 'mailpit.container', 'cloudflared.container']
const DEPLOYED_UNITS = ['application', 'queue', 'scheduler', 'console', 'socket']
const THIRD_PARTY = { mysql: IMAGES.mysql, redis: IMAGES.redis, mailpit: IMAGES.mailpit, cloudflared: IMAGES.cloudflared }
// deploy/mysql/initdb.d, in the order MySQL runs them. bootstrap.sh lists each one (planned_paths, require_sources).
const INIT_FILES = ['10-fleetbase-sandbox.sql', '20-fleetbase-storefront.sql']
const repo = (...parts) => join(REPO_ROOT, 'deploy', ...parts)
const unitPath = (...parts) => b.at('etc', 'containers', 'systemd', 'users', '1001', ...parts)
const sameAsRepo = (installed, ...source) => {
  assert.ok(existsSync(repo(...source)), `deploy/${source.join('/')} exists`)
  assert.equal(readFileSync(installed, 'utf8'), readFileSync(repo(...source), 'utf8'), installed)
}

describe('the stack user', () => {
  test('is created as a regular user, not --system, with a locked password, its own subordinate ids and linger', () => {
    b.installOk()
    const log = b.calls().join('\n')
    const useradd = b.calls().filter(line => line.startsWith('useradd '))
    assert.equal(useradd.length, 1)
    for (const part of ['--home-dir /var/lib/fleetbase', '--shell /bin/sh', '--comment fleetbase stack']) assert.ok(useradd[0].includes(part), useradd[0])
    assert.ok(useradd[0].endsWith(' fleetbase'), useradd[0])
    assert.doesNotMatch(log, /useradd .*--system/)
    assert.match(log, /^usermod --lock fleetbase$/m)
    assert.match(log, /^usermod --add-subuids 231072-296607 fleetbase$/m)
    assert.match(log, /^usermod --add-subgids 231072-296607 fleetbase$/m)
    assert.match(log, /^loginctl enable-linger fleetbase$/m)
  })

  test('starts with the first range when there are no subordinate ids yet', () => {
    rmSync(b.at('etc/subuid'))
    rmSync(b.at('etc/subgid'))
    b.installOk()
    assert.match(b.calls().join('\n'), /^usermod --add-subuids 100000-165535 fleetbase$/m)
    assert.match(b.calls().join('\n'), /^usermod --add-subgids 100000-165535 fleetbase$/m)
  })

  test('is left alone, with its subordinate ids, when it exists', () => {
    put(b.at('etc/subuid'), 'microerp:165536:65536\nfleetbase:300000:65536\n')
    put(b.at('etc/subgid'), 'microerp:165536:65536\nfleetbase:300000:65536\n')
    b.installOk({ FAKE_USER_EXISTS: '1' })
    const log = b.calls().join('\n')
    assert.doesNotMatch(log, /^useradd /m)
    assert.doesNotMatch(log, /--add-sub/)
  })

  test('starts nothing and enables nothing, and never creates the tunnel marker', () => {
    b.installOk()
    assert.doesNotMatch(b.calls().join('\n'), /^systemctl .*(start|enable|restart|stop)/m)
    assert.ok(!existsSync(b.at('etc/fleetbase/tunnel-enabled')))
  })
})

describe('/etc/fleetbase', () => {
  test('holds the environment marker uat, 0644', () => {
    b.installOk()
    assert.equal(b.readRoot('etc/fleetbase/environment'), 'uat\n')
    assert.equal(mode(b.at('etc/fleetbase/environment')), 0o644)
  })

  test('holds expected.env with the tunnel id and the three hosts in lower case, 0644', () => {
    b.installOk()
    assert.equal(
      b.readRoot('etc/fleetbase/expected.env'),
      `EXPECTED_TUNNEL_ID=${TUNNEL.toLowerCase()}\nEXPECTED_CONSOLE_HOST=${HOSTS.console}\nEXPECTED_API_HOST=${HOSTS.api}\nEXPECTED_SOCKET_HOST=${HOSTS.socket}\n`,
    )
    assert.equal(mode(b.at('etc/fleetbase/expected.env')), 0o644)
  })

  test('holds the root-owned authorized_keys with the forced command and the from address, 0644', () => {
    b.installOk()
    assert.equal(b.readRoot('etc/fleetbase/ssh/authorized_keys'), `restrict,from="192.0.2.10",command="/usr/local/bin/fleetbase-deploy" ${KEY_LINE}\n`)
    assert.equal(mode(b.at('etc/fleetbase/ssh/authorized_keys')), 0o644)
    assert.equal(mode(b.at('etc/fleetbase/ssh')), 0o755)
    assert.equal(b.ownerOf('etc/fleetbase/ssh/authorized_keys'), 'root:root')
  })

  test('holds the registry of --registry on one line, root-owned and world-readable, outside the agent directory', () => {
    b.installOk()
    assert.equal(b.readRoot('etc/fleetbase/image-registry'), `${REGISTRY}\n`)
    assert.equal(mode(b.at('etc/fleetbase/image-registry')), 0o644)
    assert.equal(b.ownerOf('etc/fleetbase/image-registry'), 'root:root')
  })

  test('follows a changed --registry on a re-run, in the file and in the auth template', () => {
    b.installOk()
    const other = 'registry.other.test:5443'
    const result = b.install({ FAKE_USER_EXISTS: '1' }, withFlag(b.args(), '--registry', other))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(b.readRoot('etc/fleetbase/image-registry'), `${other}\n`)
    assert.ok(b.readRoot('etc/bao-agent/fleetbase/registry-auth.json.ctmpl').includes(`"${other}"`))
  })

  test('holds a copy of api-common.env, 0644', () => {
    b.installOk()
    sameAsRepo(b.at('etc/fleetbase/api-common.env'), 'env', 'api-common.env')
    assert.equal(mode(b.at('etc/fleetbase/api-common.env')), 0o644)
  })

  test('holds a copy of each MySQL init script in a 0755 directory, 0644, world-readable for uid 999', () => {
    b.installOk()
    assert.deepEqual(readdirSync(repo('mysql', 'initdb.d')).sort(), INIT_FILES)
    assert.deepEqual(readdirSync(b.at('etc/fleetbase/mysql-initdb.d')).sort(), INIT_FILES)
    for (const name of INIT_FILES) {
      sameAsRepo(b.at(`etc/fleetbase/mysql-initdb.d/${name}`), 'mysql', 'initdb.d', name)
      assert.equal(mode(b.at(`etc/fleetbase/mysql-initdb.d/${name}`)), 0o644, name)
    }
    assert.equal(mode(b.at('etc/fleetbase/mysql-initdb.d')), 0o755)
  })

  test('holds the console runtime config written from the flags, with no secret, 0644 in a 0755 directory', () => {
    b.installOk()
    const config = JSON.parse(b.readRoot('etc/fleetbase/console/fleetbase.config.json'))
    assert.deepEqual(config, {
      API_HOST: `https://${HOSTS.api}`,
      SOCKETCLUSTER_HOST: HOSTS.socket,
      SOCKETCLUSTER_PORT: '443',
      SOCKETCLUSTER_SECURE: 'true',
    })
    assert.equal(mode(b.at('etc/fleetbase/console/fleetbase.config.json')), 0o644)
    assert.equal(mode(b.at('etc/fleetbase/console')), 0o755)
  })

  test('writes the console config from the host flags', () => {
    const args = withFlag(withFlag(b.args(), '--api-host', 'api.other.test'), '--socket-host', 'socket.other.test')
    assert.equal(b.install({}, args).status, 0)
    const config = JSON.parse(b.readRoot('etc/fleetbase/console/fleetbase.config.json'))
    assert.equal(config.API_HOST, 'https://api.other.test')
    assert.equal(config.SOCKETCLUSTER_HOST, 'socket.other.test')
  })

  test('has the directories the agent and the deploy need, with their modes and owners', () => {
    b.installOk()
    assert.equal(mode(b.at('etc/fleetbase')), 0o755)
    assert.equal(mode(b.at('etc/fleetbase/rendered')), 0o700)
    assert.equal(mode(b.at('etc/fleetbase/env')), 0o750)
    assert.equal(b.ownerOf('etc/fleetbase/rendered'), 'root:root')
    assert.equal(b.ownerOf('etc/fleetbase/env'), 'root:fleetbase')
    assert.equal(b.ownerOf('etc/fleetbase/registry'), 'root:fleetbase')
    assert.equal(fullMode(b.at('etc/fleetbase/registry')), 0o2750)
  })

  test('has no secrets directory, no env file and no registry file: the agent writes those', () => {
    b.installOk()
    assert.ok(!existsSync(b.at('etc/fleetbase/secrets')))
    assert.deepEqual(readdirSync(b.at('etc/fleetbase/env')), [])
    assert.deepEqual(readdirSync(b.at('etc/fleetbase/registry')), [])
    assert.deepEqual(readdirSync(b.at('etc/fleetbase/rendered')), [])
  })
})

describe('/var/lib/fleetbase', () => {
  test('has a root-owned home the stack user can enter, and state, .config, .local and .cache of its own', () => {
    b.installOk()
    assert.equal(mode(b.at('var/lib/fleetbase')), 0o750)
    assert.equal(mode(b.at('var/lib/fleetbase/state')), 0o750)
    for (const name of ['.config', '.local', '.cache']) assert.equal(mode(b.at('var/lib/fleetbase', name)), 0o700, name)
    assert.equal(b.ownerOf('var/lib/fleetbase'), 'root:fleetbase')
    assert.equal(b.ownerOf('var/lib/fleetbase/state'), 'fleetbase:fleetbase')
    for (const name of ['.config', '.local', '.cache']) assert.equal(b.ownerOf(`var/lib/fleetbase/${name}`), 'fleetbase:fleetbase', name)
  })

  test('makes state/bundles as the stack user itself, never as root', () => {
    b.installOk()
    assert.ok(b.calls().some(line => /^runuser -u fleetbase -- mkdir -p \S*var\/lib\/fleetbase\/state\/bundles$/.test(line)), b.calls().join('\n'))
    assert.ok(existsSync(b.at('var/lib/fleetbase/state/bundles')))
  })

  test('has no mounted directory and no mounted lock, unlike micro-erp', () => {
    b.installOk()
    assert.ok(!existsSync(b.at('var/lib/fleetbase/state/mounted')))
    assert.ok(!existsSync(b.at('var/lib/fleetbase/state/mounted.lock')))
  })

  test('refuses to write through a symlink under the home, and changes nothing it points at', () => {
    put(b.at('var/lib/fleetbase/placeholder'), '')
    b.symlink('var/lib/fleetbase/state', 'etc')
    const before = mode(b.at('etc'))
    const result = b.install({ FAKE_USER_EXISTS: '1' })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /symlink/)
    assert.equal(mode(b.at('etc')), before)
    assert.ok(!existsSync(b.at('etc/bundles')))
  })
})

describe('the units', () => {
  test('are the 13 units of the repository, root-owned 0644 in a 0755 directory named by the uid of the stack user', () => {
    b.installOk()
    for (const name of UNITS) {
      sameAsRepo(unitPath(name), 'quadlet', name)
      assert.equal(mode(unitPath(name)), 0o644, name)
      assert.equal(b.ownerOf(`etc/containers/systemd/users/1001/${name}`), 'root:root', name)
    }
    assert.deepEqual(readdirSync(unitPath()).filter(name => !name.endsWith('.d')).sort(), [...UNITS].sort())
    assert.equal(mode(unitPath()), 0o755)
  })

  test('the repository ships exactly the 13 units that the installer is tested against', () => {
    assert.ok(existsSync(repo('quadlet')))
    assert.deepEqual(readdirSync(repo('quadlet')).sort(), [...UNITS].sort())
  })

  test('give the deployed units a drop-in directory the stack user owns, empty until the first deploy', () => {
    b.installOk()
    for (const unit of DEPLOYED_UNITS) {
      const dir = unitPath(`${unit}.container.d`)
      assert.equal(mode(dir), 0o755, unit)
      assert.deepEqual(readdirSync(dir), [], unit)
      assert.equal(b.ownerOf(`etc/containers/systemd/users/1001/${unit}.container.d`), 'fleetbase:fleetbase', unit)
    }
  })

  test('pin the four third-party images in root-owned drop-ins from the flags', () => {
    b.installOk()
    for (const [unit, image] of Object.entries(THIRD_PARTY)) {
      const dropin = unitPath(`${unit}.container.d`, '10-image.conf')
      assert.equal(readFileSync(dropin, 'utf8'), `[Container]\nImage=${image}\n`, unit)
      assert.equal(mode(dropin), 0o644, unit)
      assert.equal(mode(unitPath(`${unit}.container.d`)), 0o755, unit)
      assert.equal(b.ownerOf(`etc/containers/systemd/users/1001/${unit}.container.d`), 'root:root', unit)
      assert.equal(b.ownerOf(`etc/containers/systemd/users/1001/${unit}.container.d/10-image.conf`), 'root:root', unit)
    }
  })

  test('follow a changed image flag on a re-run', () => {
    b.installOk()
    const newer = `docker.io/library/redis@sha256:${'9'.repeat(64)}`
    const result = b.install({ FAKE_USER_EXISTS: '1' }, withFlag(b.args(), '--redis-image', newer))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(readFileSync(unitPath('redis.container.d', '10-image.conf'), 'utf8'), `[Container]\nImage=${newer}\n`)
  })

  test('are staged with the third-party drop-ins for the Quadlet generator, which then judges them', () => {
    b.installOk()
    const runs = b.calls().filter(line => line.startsWith('generator '))
    assert.equal(runs.length, 1, b.calls().join('\n'))
    assert.match(runs[0], /^generator --user --dryrun /)
    const files = runs[0].split('files=')[1].split(' ').filter(Boolean)
    for (const unit of VALIDATED) assert.ok(files.includes(unit), `${unit} is validated`)
    for (const unit of ['mysql', 'redis', 'mailpit', 'cloudflared']) assert.ok(files.includes(`${unit}.container.d`), unit)
    for (const unit of ['application', 'queue', 'scheduler', 'console', 'socket']) {
      assert.ok(!files.includes(`${unit}.container`), `${unit} has no image yet, so it is not validated`)
    }
  })

  test('are not installed when the generator refuses them', () => {
    const before = b.rootState()
    const result = b.install({ FAKE_GENERATOR_RC: '1' })
    assert.equal(result.status, 1)
    assert.deepEqual(b.rootState(), before)
    assert.equal(b.calls().filter(line => /^(useradd|usermod|loginctl|chown) /.test(line)).length, 0)
  })

  test('are not validated when the generator check is skipped', () => {
    const result = b.install({ FLEETBASE_QUADLET_GENERATOR: 'skip' })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(b.calls().filter(line => line.startsWith('generator ')).length, 0)
  })
})

describe('the tools', () => {
  test('puts the forced command in /usr/local/bin, 0755, and the apply helper in its own directory, 0700', () => {
    b.installOk()
    assert.ok(existsSync(repo('vm', 'fleetbase-deploy')), 'deploy/vm/fleetbase-deploy exists')
    assert.equal(readFileSync(b.at('usr/local/bin/fleetbase-deploy'), 'utf8'), readFileSync(b.source('vm', 'fleetbase-deploy'), 'utf8'))
    assert.equal(mode(b.at('usr/local/bin/fleetbase-deploy')), 0o755)
    assert.equal(readFileSync(b.at('usr/local/lib/fleetbase/apply-fleetbase.sh'), 'utf8'), readFileSync(b.source('vm', 'bao-agent', 'apply-fleetbase.sh'), 'utf8'))
    assert.equal(mode(b.at('usr/local/lib/fleetbase/apply-fleetbase.sh')), 0o700)
    assert.ok((statSync(repo('vm', 'fleetbase-deploy')).mode & 0o111) !== 0, 'the script in the repository is executable')
  })

  test('installs the sshd drop-in of Fleetbase after sshd -t passes, then reloads ssh', () => {
    b.installOk()
    assert.ok(existsSync(repo('vm', 'sshd-fleetbase.conf')))
    assert.equal(readFileSync(b.at('etc/ssh/sshd_config.d/50-fleetbase.conf'), 'utf8'), readFileSync(repo('vm', 'sshd-fleetbase.conf'), 'utf8'))
    assert.equal(mode(b.at('etc/ssh/sshd_config.d/50-fleetbase.conf')), 0o644)
    const calls = b.calls()
    const test_ = calls.indexOf('sshd -t')
    const reload = calls.indexOf('systemctl reload ssh')
    assert.ok(test_ >= 0 && reload > test_, calls.join('\n'))
  })

  test('removes the new drop-in and does not reload ssh when sshd -t rejects it, exiting 1', () => {
    const result = b.install({ FAKE_SSHD_RC: '1' })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /sshd -t/)
    assert.ok(!existsSync(b.at('etc/ssh/sshd_config.d/50-fleetbase.conf')))
    assert.ok(!b.calls().includes('systemctl reload ssh'))
  })

  test('puts the previous drop-in back when sshd -t rejects the new one', () => {
    put(b.at('etc/ssh/sshd_config.d/50-fleetbase.conf'), '# previous\n')
    const result = b.install({ FAKE_SSHD_RC: '1', FAKE_USER_EXISTS: '1' })
    assert.equal(result.status, 1)
    assert.equal(b.readRoot('etc/ssh/sshd_config.d/50-fleetbase.conf'), '# previous\n')
    assert.deepEqual(readdirSync(b.at('etc/ssh/sshd_config.d')).filter(name => name.includes('.bak')), [])
  })
})

describe('the Bao Agent', () => {
  test('installs its config 0600 in a 0700 directory of its own, with the OpenBao address filled in', () => {
    b.installOk()
    const dir = b.at('etc/bao-agent/fleetbase')
    assert.equal(mode(dir), 0o700)
    assert.ok(existsSync(repo('vm', 'bao-agent', 'agent.hcl')))
    const hcl = readFileSync(join(dir, 'agent.hcl'), 'utf8')
    assert.ok(hcl.includes(BAO_ADDR))
    assert.doesNotMatch(hcl, /@BAO_ADDR@/)
    assert.equal(mode(join(dir, 'agent.hcl')), 0o600)
    assert.equal(readFileSync(join(dir, 'policy.hcl'), 'utf8'), readFileSync(repo('vm', 'bao-agent', 'policy.hcl'), 'utf8'))
    assert.equal(mode(join(dir, 'policy.hcl')), 0o600)
  })

  test('installs the five templates, 0600, with only the registry of --registry filled in', () => {
    b.installOk()
    const templates = readdirSync(repo('vm', 'bao-agent')).filter(name => name.endsWith('.ctmpl')).sort()
    assert.deepEqual(templates, ['api.env.ctmpl', 'cloudflared.env.ctmpl', 'mysql.env.ctmpl', 'registry-auth.json.ctmpl', 'socket.env.ctmpl'])
    const auth = readFileSync(repo('vm', 'bao-agent', 'registry-auth.json.ctmpl'), 'utf8')
    assert.match(auth, /"@REGISTRY@"/, 'the shipped auth template names no registry of its own')
    assert.match(b.readRoot('etc/bao-agent/fleetbase/registry-auth.json.ctmpl'), new RegExp(`"auths":\\{"${REGISTRY.replace(/\./g, '\\.')}":`))
    for (const name of templates) {
      const shipped = readFileSync(repo('vm', 'bao-agent', name), 'utf8').replaceAll('@REGISTRY@', REGISTRY)
      assert.equal(readFileSync(b.at('etc/bao-agent/fleetbase', name), 'utf8'), shipped, name)
      assert.equal(mode(b.at('etc/bao-agent/fleetbase', name)), 0o600, name)
    }
  })

  test('installs its own systemd unit, 0644, and reloads systemd for the system and the stack user manager', () => {
    b.installOk()
    assert.equal(readFileSync(b.at('etc/systemd/system/bao-agent-fleetbase.service'), 'utf8'), readFileSync(repo('vm', 'bao-agent', 'bao-agent-fleetbase.service'), 'utf8'))
    assert.equal(mode(b.at('etc/systemd/system/bao-agent-fleetbase.service')), 0o644)
    const calls = b.calls()
    assert.ok(calls.includes('systemctl daemon-reload'))
    assert.ok(calls.includes('systemctl --user -M fleetbase@.host daemon-reload'))
  })

  test('never writes role_id or secret_id', () => {
    b.installOk()
    assert.ok(!existsSync(b.at('etc/bao-agent/fleetbase/role_id')))
    assert.ok(!existsSync(b.at('etc/bao-agent/fleetbase/secret_id')))
  })

  test('leaves the CA of the host byte for byte as it was', () => {
    b.installOk()
    assert.equal(b.readRoot('etc/bao-agent/openbao-ca.pem'), CERT)
  })
})

describe('what stays untouched', () => {
  // Every file the host had before bootstrap ran: micro-erp's trees, the registries drop-ins, the shared
  // CA, and the subordinate id files (the fake usermod writes none of them).
  const hostFiles = () => {
    const owned = ['etc/micro-erp', 'var/lib/micro-erp', 'etc/containers/registries.conf.d'].flatMap(path => treeState(b.at(path)).map(entry => `${path}/${entry}`))
    return [...owned, ...treeState(b.at('etc')).filter(entry => /^(subuid|subgid|bao-agent\/openbao-ca\.pem) /.test(entry))]
  }

  test('writes nothing in the tree of micro-erp, the registries drop-ins, the CA or the subordinate id files', () => {
    const before = hostFiles()
    assert.ok(before.length >= 8, `the host seed is in place: ${before.length} entries`)
    b.installOk()
    assert.deepEqual(hostFiles(), before)
  })

  test('a second run changes no file and creates no user again', () => {
    b.installOk()
    const first = b.rootState()
    const mark = b.calls().length
    const result = b.install({ FAKE_USER_EXISTS: '1' })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(b.rootState(), first)
    assert.equal(b.calls().slice(mark).filter(line => line.startsWith('useradd ')).length, 0)
  })
})

describe('the staged render', () => {
  test('is applied again once, when the agent has staged files, so a changed host or tunnel takes effect now', () => {
    put(b.at('etc/fleetbase/rendered/api.env'), 'KV_VERSION=1\nAPP_KEY=SENTINEL-secret-key\n', 0o600)
    const result = b.installOk({ FAKE_USER_EXISTS: '1' })
    const runs = b.calls().filter(line => line.startsWith('apply-fleetbase '))
    assert.equal(runs.length, 1, b.calls().join('\n'))
    assert.match(runs[0], new RegExp(`^apply-fleetbase config=${b.at('etc/fleetbase').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} user=(fleetbase)?$`))
    assert.doesNotMatch(result.stdout + result.stderr + b.calls().join('\n'), /SENTINEL/)
  })

  test('is not applied when nothing is staged', () => {
    b.installOk()
    assert.deepEqual(b.calls().filter(line => line.startsWith('apply-fleetbase ')), [])
  })

  test('exits 1 after installing everything when the apply refuses', () => {
    put(b.at('etc/fleetbase/rendered/api.env'), 'KV_VERSION=1\n', 0o600)
    const result = b.install({ FAKE_USER_EXISTS: '1', FAKE_APPLY_RC: '1' })
    assert.equal(result.status, 1)
    assert.ok(existsSync(b.at('usr/local/bin/fleetbase-deploy')))
  })
})

describe('rootless podman', () => {
  test('is checked as the stack user in a clean session once its runtime directory exists', () => {
    put(b.at('run/user/1001/.keep'), '')
    b.installOk()
    const calls = b.calls()
    assert.ok(calls.some(line => /^setsid -w runuser -u fleetbase -- env -i /.test(line)), calls.join('\n'))
    assert.ok(calls.some(line => /^podman info XDG_RUNTIME_DIR=\/run\/user\/1001 HOME=\/var\/lib\/fleetbase$/.test(line)), calls.join('\n'))
  })

  test('is skipped with a warning while the user manager has made no runtime directory yet', () => {
    const result = b.installOk()
    assert.equal(b.calls().filter(line => line.startsWith('podman ')).length, 0)
    assert.match(result.stderr, /warning/)
  })
})
